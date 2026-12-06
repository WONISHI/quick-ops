import React, { useEffect, useState, useRef, useMemo } from 'react';
import { vscode } from '@utils/vscode';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faMagnifyingGlass, faFolderPlus, faCodeBranch, faChevronRight, faChevronDown, faArrowRightToBracket, faSpinner } from '@fortawesome/free-solid-svg-icons';
import { faGithub, faGitlab } from '@fortawesome/free-brands-svg-icons';
import styles from '@pages/recent-projects-app/index.module.css';
import FileIcon from '@components/FileIcon';
import RecentProjectContextMenu from '@pages/recent-projects-app/components/recent-project-context-menu';
import RecentProjectsSkeleton from '@pages/recent-projects-app/components/recent-projects-skeleton';
import SearchViewWrapper from '@pages/recent-projects-app/components/search-view-wrapper';
import TreeDragDropContainer, { type TreeDraggingEntity } from '@pages/recent-projects-app/components/tree-drag-drop-container';
import Tooltip from '@components/Tooltip';
import Scrollbar, { type ScrollbarInstance } from '@components/Scrollbar';
import { isImageFile, isExcelFile, isPdfFile, getDisplayPath } from '@/utils';
import { FileGitStatusBadge, FolderGitStatusDot } from '@pages/recent-projects-app/components/git-status-mark';
import { getGitStatusTitle } from '@pages/recent-projects-app/components/git-status-mark/src/uitls';
import type { Project, DirChild, SearchMatch, SearchResult, ContextMenuPayload } from '@/pages/recent-projects-app/src/type';
import type { DiagnosticSummary, MetadataPatchItem, PendingCreateEntity, PendingRenameEntity, DraggingEntity, SearchReturnState } from '@/pages/recent-projects-app/src/type';

type ExternalSystemFile = File & {
  path?: string;
};

type StickyTreeItem = {
  path: string;
  name: string;
  isFolder: boolean;
  status?: string;
  depth: number;
};


const isChangedTreeStatus = (status?: string) => {
  const key = String(status || '')
    .replace(/\[|\]/g, '')
    .trim()
    .charAt(0)
    .toUpperCase();

  return ['M', 'U', 'A', 'D', 'R', 'C', '?'].includes(key);
};

const isSameStickyTreeItems = (left: StickyTreeItem[], right: StickyTreeItem[]) => {
  if (left.length !== right.length) return false;

  return left.every((item, index) => {
    const target = right[index];

    return item.path === target.path && item.name === target.name && item.isFolder === target.isFolder && item.status === target.status && item.depth === target.depth;
  });
};

const isAbsoluteLocalPath = (pathValue: string) => {
  return pathValue.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(pathValue) || pathValue.startsWith('\\\\');
};

const getExternalSourceFileName = (sourcePath: string) => {
  const parts = sourcePath.replace(/\\/g, '/').split('/').filter(Boolean);

  return parts[parts.length - 1] || '';
};

const readFileAsBase64 = (file: File): Promise<string> => {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();

    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const separatorIndex = result.indexOf(',');

      resolve(separatorIndex >= 0 ? result.slice(separatorIndex + 1) : result);
    };
    reader.onerror = () => {
      reject(reader.error || new Error(`无法读取文件：${file.name}`));
    };
    reader.readAsDataURL(file);
  });
};

export default function RecentProjectsApp() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [currentUri, setCurrentUri] = useState('');
  const currentUriRef = useRef('');
  const [currentWorkspace, setCurrentWorkspace] = useState<Project | null>(null);
  const [isInitLoading, setIsInitLoading] = useState(true);
  const [isFocusMode, setIsFocusMode] = useState(false);
  const [isFocusLocked, setIsFocusLocked] = useState(false);
  const [focusRootPath, setFocusRootPath] = useState('');
  const [focusRootName, setFocusRootName] = useState('');
  const focusRootPathRef = useRef('');
  const focusRootNameRef = useRef('');

  const [lastOpenedPath, setLastOpenedPath] = useState('');

  useEffect(() => {
    currentUriRef.current = currentUri;
  }, [currentUri]);

  const getInitialSearchQuery = () => {
    const state = vscode.getState() as { searchQuery?: string } | undefined;

    if (!state) {
      return '';
    }

    return state.searchQuery || '';
  };

  const [searchQuery, setSearchQuery] = useState<string>(getInitialSearchQuery);

  const [selectedPath, setSelectedPath] = useState<string>('');
  const selectedPathRef = useRef('');
  /** 当前编辑器真正打开的文件路径，不能被目录树上的普通选中覆盖。 */
  const activeFilePathRef = useRef('');
  const autoScrollTarget = useRef<string | null>(null);
  const listScrollbarRef = useRef<ScrollbarInstance>(null);
  const [topStickyTreeItems, setTopStickyTreeItems] = useState<StickyTreeItem[]>([]);
  const [bottomStickyTreeItems, setBottomStickyTreeItems] = useState<StickyTreeItem[]>([]);
  const topStickyTreeItemsRef = useRef<StickyTreeItem[]>([]);
  const bottomStickyTreeItemsRef = useRef<StickyTreeItem[]>([]);
  const stickyTreeFrameRef = useRef<number | null>(null);

  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set());
  const expandedPathsRef = useRef<Set<string>>(new Set());
  const recursiveFolderExpandStatesRef = useRef<
    Map<
      string,
      {
        projectName: string;
        pendingPaths: Set<string>;
        processedPaths: Set<string>;
      }
    >
  >(new Map());
  useEffect(() => {
    expandedPathsRef.current = expandedPaths;
  }, [expandedPaths]);
  const collapseRevealGuardUntilRef = useRef(0);
  const [loadingPaths, setLoadingPaths] = useState<Set<string>>(new Set());
  const [dirChildren, setDirChildren] = useState<Record<string, DirChild[]>>({});
  const dirChildrenRef = useRef<Record<string, DirChild[]>>({});
  const normalDirChildrenBeforeFocusRef = useRef<Record<string, DirChild[]>>({});

  useEffect(() => {
    dirChildrenRef.current = dirChildren;
  }, [dirChildren]);

  const projectsRef = useRef<Project[]>([]);

  useEffect(() => {
    projectsRef.current = projects;
  }, [projects]);

  useEffect(() => {
    selectedPathRef.current = selectedPath;
  }, [selectedPath]);

  const currentWorkspaceRef = useRef<Project | null>(null);

  useEffect(() => {
    currentWorkspaceRef.current = currentWorkspace;
  }, [currentWorkspace]);

  const [branchMap, setBranchMap] = useState<Record<string, string>>({});
  const [contextMenu, setContextMenu] = useState<{
    visible: boolean;
    x: number;
    y: number;
    type: 'top' | 'sub';
    payload: ContextMenuPayload;
    selectedItems?: { path: string; name: string; isFolder: boolean }[];
  }>({
    visible: false,
    x: 0,
    y: 0,
    type: 'top',
    payload: { path: '' },
  });
  const [copiedFilePath, setCopiedFilePath] = useState('');

  const [selectedItems, setSelectedItems] = useState<Set<string>>(new Set());
  const selectedItemsRef = useRef<Set<string>>(new Set());
  const lastClickedIndexRef = useRef<number>(-1);

  useEffect(() => {
    selectedItemsRef.current = selectedItems;
  }, [selectedItems]);

  const getFocusModeFlatItems = (): { path: string; name: string; isFolder: boolean }[] => {
    const result: { path: string; name: string; isFolder: boolean }[] = [];
    const allChildren = dirChildrenRef.current;
    const expanded = expandedPathsRef.current || new Set<string>();
    const visited = new Set<string>();

    const collect = (parentPath: string) => {
      const children = allChildren[parentPath];
      if (!children) return;
      children.forEach((child) => {
        if (visited.has(child.path)) return;
        visited.add(child.path);
        result.push({ path: child.path, name: child.name, isFolder: child.isFolder });
        if (child.isFolder && expanded.has(child.path)) {
          collect(child.path);
        }
      });
    };

    const treeRootPath = focusRootPath || currentWorkspaceRef.current?.fsPath || currentUriRef.current;

    if (treeRootPath) {
      collect(treeRootPath);
    }

    return result;
  };

  const clearSelection = () => {
    const next = new Set<string>();

    selectedItemsRef.current = next;
    setSelectedItems(next);
    lastClickedIndexRef.current = -1;
  };

  const handleItemClick = (e: React.MouseEvent, childPath: string) => {
      const isMulti = e.metaKey || e.ctrlKey;
      const isRange = e.shiftKey && !isMulti;

      if (isMulti) {
        e.preventDefault();
        const next = new Set(selectedItemsRef.current);
        const currentSelectedPath = selectedPathRef.current;

        if (next.size === 0 && currentSelectedPath) {
          next.add(currentSelectedPath);
        }

        const isRemoving = next.has(childPath);

        if (isRemoving) {
          next.delete(childPath);
        } else {
          next.add(childPath);
        }

        let nextSelectedPath = currentSelectedPath;

        if (!isRemoving) {
          nextSelectedPath = childPath;
        } else if (currentSelectedPath === childPath) {
          nextSelectedPath = next.values().next().value || '';
        }

        selectedItemsRef.current = next;
        setSelectedItems(next);
        selectedPathRef.current = nextSelectedPath;
        setSelectedPath(nextSelectedPath);
        lastClickedIndexRef.current = getFocusModeFlatItems().findIndex((item) => item.path === childPath);
        return true;
      }

      if (isRange) {
        const flatItems = getFocusModeFlatItems();
        const idx = flatItems.findIndex((item) => item.path === childPath);
        const lastIdx = lastClickedIndexRef.current;

        if (lastIdx >= 0 && idx >= 0 && lastIdx < flatItems.length) {
          const start = Math.min(lastIdx, idx);
          const end = Math.max(lastIdx, idx);
          const range = new Set(flatItems.slice(start, end + 1).map((item) => item.path));

          selectedItemsRef.current = range;
          setSelectedItems(range);
          selectedPathRef.current = childPath;
          setSelectedPath(childPath);
        }

        return true;
      }

      clearSelection();
      lastClickedIndexRef.current = getFocusModeFlatItems().findIndex((item) => item.path === childPath);
      return false;
  };

  const [isSearchMode, setIsSearchMode] = useState(false);
  const isSearchModeRef = useRef(false);
  const [searchTargetProject, setSearchTargetProject] = useState<ContextMenuPayload | null>(null);
  const searchTargetProjectRef = useRef<ContextMenuPayload | null>(null);
  const [folderSearchQuery, setFolderSearchQuery] = useState('');
  const folderSearchQueryRef = useRef('');
  const [folderSearchType, setFolderSearchType] = useState<'content' | 'name'>('content');
  const folderSearchTypeRef = useRef<'content' | 'name'>('content');
  const [fileNameSearchResults, setFileNameSearchResults] = useState<DirChild[]>([]);
  const [folderSearchResults, setFolderSearchResults] = useState<SearchResult[]>([]);
  const folderSearchResultsRef = useRef<SearchResult[]>([]);
  const [folderSearchTotalMatches, setFolderSearchTotalMatches] = useState(0);
  const [isSearchingFolder, setIsSearchingFolder] = useState(false);
  const [folderSearchError, setFolderSearchError] = useState('');
  const [currentActiveMatch, setCurrentActiveMatch] = useState(0);
  const [searchRefreshVersion, setSearchRefreshVersion] = useState(0);
  const silentSearchRefreshRef = useRef(false);
  const pendingSilentResultsRef = useRef<{ results: SearchResult[]; fileNameResults: DirChild[] }>({ results: [], fileNameResults: [] });
  const lastSubmittedSearchKeyRef = useRef('');
  const pendingSearchResponseModeRef = useRef<'normal' | 'silent'>('normal');
  const latestSearchRequestIdRef = useRef(0);
  const activeSearchRequestIdRef = useRef(0);
  const hasFocusSearchQueryRef = useRef(false);
  const isFocusModeRef = useRef(false);
  const isFocusLockedRef = useRef(false);
  const hasInitializedDefaultFocusRef = useRef(false);

  /**
   * 右键“查找文件内容”是临时搜索页。
   *
   * 从普通列表进入：返回普通列表；
   * 从专注模式进入：返回专注模式；
   * 从专注模式 + 锁定模式进入：返回专注模式 + 锁定模式。
   */
  const searchReturnStateRef = useRef<SearchReturnState | null>(null);

  const [pendingCreateEntity, setPendingCreateEntity] = useState<PendingCreateEntity | null>(null);
  const [pendingCreateName, setPendingCreateName] = useState('');
  const pendingCreateEntityRef = useRef<PendingCreateEntity | null>(null);
  const pendingCreateNameRef = useRef('');
  const pendingCreateBlurConfirmingRef = useRef(false);
  const pendingCreateInputRef = useRef<HTMLInputElement>(null);

  const [pendingRenameEntity, setPendingRenameEntity] = useState<PendingRenameEntity | null>(null);
  const [pendingRenameName, setPendingRenameName] = useState('');
  const pendingRenameEntityRef = useRef<PendingRenameEntity | null>(null);
  const pendingRenameNameRef = useRef('');
  const pendingRenameBlurConfirmingRef = useRef(false);
  const pendingRenameInputRef = useRef<HTMLInputElement>(null);

  const [draggingEntity, setDraggingEntity] = useState<DraggingEntity | null>(null);
  const [dragOverPath, setDragOverPath] = useState('');
  const [invalidDragOverPath, setInvalidDragOverPath] = useState('');
  const dragExpandTimerRef = useRef<number | null>(null);
  const dragExpandTargetPathRef = useRef('');

  const clearDragExpandTimer = () => {
    if (dragExpandTimerRef.current !== null) {
      window.clearTimeout(dragExpandTimerRef.current);
      dragExpandTimerRef.current = null;
    }

    dragExpandTargetPathRef.current = '';
  };

  useEffect(() => {
    isSearchModeRef.current = isSearchMode;
  }, [isSearchMode]);

  useEffect(() => {
    searchTargetProjectRef.current = searchTargetProject;
  }, [searchTargetProject]);

  useEffect(() => {
    folderSearchQueryRef.current = folderSearchQuery;
  }, [folderSearchQuery]);

  useEffect(() => {
    folderSearchTypeRef.current = folderSearchType;
  }, [folderSearchType]);

  useEffect(() => {
    folderSearchResultsRef.current = folderSearchResults;
  }, [folderSearchResults]);

  useEffect(() => {
    vscode.postMessage({
      type: 'setFocusModeContext',
      enabled: isFocusMode,
    });
  }, [isFocusMode]);

  useEffect(() => {
    isFocusLockedRef.current = isFocusLocked;
  }, [isFocusLocked]);

  useEffect(() => {
    if (!pendingCreateEntity) return;

    window.setTimeout(() => {
      pendingCreateInputRef.current?.focus();
      pendingCreateInputRef.current?.select();
    }, 0);
  }, [pendingCreateEntity]);

  useEffect(() => {
    pendingCreateEntityRef.current = pendingCreateEntity;
  }, [pendingCreateEntity]);

  useEffect(() => {
    pendingCreateNameRef.current = pendingCreateName;
  }, [pendingCreateName]);

  useEffect(() => {
    if (!pendingRenameEntity) return;

    window.setTimeout(() => {
      const input = pendingRenameInputRef.current;

      if (!input) return;

      const fileName = pendingRenameEntity.name || '';
      const extensionIndex = pendingRenameEntity.isFolder ? -1 : fileName.lastIndexOf('.');
      const selectionEnd = extensionIndex > 0 ? extensionIndex : fileName.length;

      input.focus();
      input.setSelectionRange(0, selectionEnd);
    }, 0);
  }, [pendingRenameEntity]);

  useEffect(() => {
    pendingRenameEntityRef.current = pendingRenameEntity;
  }, [pendingRenameEntity]);

  useEffect(() => {
    pendingRenameNameRef.current = pendingRenameName;
  }, [pendingRenameName]);

  const normalizeFallbackPath = (pathValue: string) => {
    return decodeURIComponent(pathValue.split('?')[0])
      .replace(/^file:\/\//, '')
      .replace(/\\/g, '/')
      .replace(/\/+$/, '');
  };

  const normalizePatchPath = (pathValue: string) => {
    if (!pathValue) return '';

    try {
      if (pathValue.includes('://')) {
        const url = new URL(pathValue);

        if (url.protocol === 'file:') {
          let decoded = decodeURIComponent(url.pathname || '');

          if (/^\/[a-zA-Z]:\//.test(decoded)) {
            decoded = decoded.slice(1);
          }

          return decoded.replace(/\\/g, '/').replace(/\/+$/, '');
        }

        return decodeURIComponent(url.pathname || pathValue)
          .replace(/\\/g, '/')
          .replace(/\/+$/, '');
      }
    } catch {
      return normalizeFallbackPath(pathValue);
    }

    return normalizeFallbackPath(pathValue);
  };

  /**
   * @description 按文件路径合并内容搜索结果
   *
   * 文件变化会触发静默重新搜索。若前一次搜索尚未结束，多个批次可能在很短
   * 时间内交错返回，因此这里以完整文件路径为唯一键，保证同一个文件只出现一次。
   */
  const mergeContentSearchResults = (previous: SearchResult[], incoming: SearchResult[]) => {
    const resultMap = new Map<string, SearchResult>();

    [...previous, ...incoming].forEach((item, index) => {
      const key = normalizePatchPath(item.fullPath || item.file || '') || `__content_search_result_${index}`;

      resultMap.set(key, item);
    });

    return Array.from(resultMap.values());
  };

  /**
   * @description 按文件路径合并文件名搜索结果
   */
  const mergeFileNameSearchResults = (previous: DirChild[], incoming: DirChild[]) => {
    const resultMap = new Map<string, DirChild>();

    [...previous, ...incoming].forEach((item, index) => {
      const key = normalizePatchPath(item.path || '') || `__file_name_search_result_${index}`;

      resultMap.set(key, item);
    });

    return Array.from(resultMap.values());
  };

  const applyMetadataPatchToItem = <T extends Record<string, any>>(item: T, patchMap: Map<string, MetadataPatchItem>): T => {
    const itemPath = item.path || item.fullPath || item.fsPath;
    const patch = patchMap.get(normalizePatchPath(itemPath || ''));

    if (!patch) return item;

    return {
      ...item,
      status: patch.status,
      diagnostics: patch.diagnostics || { errors: 0, warnings: 0 },
    };
  };

  const getDiagnosticSummary = (item: any): DiagnosticSummary => {
    const diagnostics = item?.diagnostics || {};

    return {
      errors: Math.max(0, Number(diagnostics.errors) || 0),
      warnings: Math.max(0, Number(diagnostics.warnings) || 0),
    };
  };

  const getDiagnosticsTitle = (item: any) => {
    const diagnostics = getDiagnosticSummary(item);

    if (!diagnostics.errors && !diagnostics.warnings) {
      return '';
    }

    return `错误 ${diagnostics.errors}，警告 ${diagnostics.warnings}`;
  };

  const formatTooltipPath = (pathValue: string) => {
    const normalizedPath = normalizePatchPath(pathValue || '');

    if (!normalizedPath) return '';

    const normalized = normalizedPath.replace(/\\/g, '/');
    const userHomeMatch = normalized.match(/^\/Users\/[^/]+(\/.*)?$/);

    if (userHomeMatch) {
      return `~${userHomeMatch[1] || ''}`;
    }

    const windowsHomeMatch = normalized.match(/^[a-zA-Z]:\/Users\/[^/]+(\/.*)?$/);

    if (windowsHomeMatch) {
      return `~${windowsHomeMatch[1] || ''}`;
    }

    return normalized;
  };

  const getSimpleGitStatusText = (status?: string, isFolder: boolean = false) => {
    const rawStatus = String(status || '').trim();

    if (!rawStatus) return '';

    if (isFolder) {
      return '包含强调项';
    }

    const statusTextMap: Record<string, string> = {
      U: '未跟踪的',
      '?': '未跟踪的',
      M: '已修改',
      A: '已添加',
      D: '已删除',
      R: '已重命名',
      C: '已复制',
      I: '已忽略',
      '!': '已忽略',
      X: '存在冲突',
      T: '类型已变更',
    };

    const cleanStatus = rawStatus
      .replace(/\[|\]/g, '')
      .replace(/^\s*[·•-]?\s*/, '')
      .trim();

    const statusTokens = cleanStatus
      .split(/[\s,|/]+/)
      .map((item) => item.trim())
      .filter(Boolean);

    const matchedToken = statusTokens.find((item) => {
      const key = item[0]?.toUpperCase();

      return !!key && Object.prototype.hasOwnProperty.call(statusTextMap, key);
    });

    if (matchedToken) {
      return statusTextMap[matchedToken[0].toUpperCase()];
    }

    const compactStatus = cleanStatus.replace(/\s+/g, '');
    const matchedKey = Object.keys(statusTextMap).find((key) => {
      return key === '?' ? compactStatus.includes('?') : compactStatus.toUpperCase().includes(key);
    });

    if (matchedKey) {
      return statusTextMap[matchedKey];
    }

    const fallbackText = getGitStatusTitle('', cleanStatus || rawStatus)
      .replace(/\[|\]/g, '')
      .replace(/^\s*[·•-]?\s*/, '')
      .trim();

    const fallbackKey = fallbackText[0]?.toUpperCase();

    if (fallbackKey && Object.prototype.hasOwnProperty.call(statusTextMap, fallbackKey)) {
      return statusTextMap[fallbackKey];
    }

    return fallbackText || cleanStatus || rawStatus;
  };

  const getProblemTooltipText = (item: any, isFolder: boolean = false) => {
    const diagnostics = getDiagnosticSummary(item);
    const total = diagnostics.errors + diagnostics.warnings;

    if (!total) return '';

    if (isFolder) {
      if (diagnostics.errors > 0) return '包含错误';
      return '包含警告';
    }

    return `此文件存在 ${total} 个问题`;
  };

  const getTreeTooltipContent = (pathValue: string, item: any, isFolder: boolean = false) => {
    const displayPath = formatTooltipPath(pathValue || item?.path || item?.fsPath || '');
    const meta = [getProblemTooltipText(item, isFolder), getSimpleGitStatusText(item?.status, isFolder)].filter(Boolean);

    if (!displayPath && meta.length === 0) return null;

    if (meta.length === 0) return displayPath;

    return `${displayPath} · ${meta.join(' · ')}`;
  };

  const getRootProjectTooltipContent = (pathValue: string, item: any) => {
    const displayPath = formatTooltipPath(pathValue || item?.fsPath || '');
    const meta = [getProblemTooltipText(item, true)].filter(Boolean);

    if (!displayPath && meta.length === 0) return null;

    if (meta.length === 0) return displayPath;

    return `${displayPath} · ${meta.join(' · ')}`;
  };

  const getSearchNameHighlightTokens = (query: string) => {
    const value = String(query || '').trim();

    if (!value) return [] as string[];

    const tokenSet = new Set<string>();
    const parts = value
      .replace(/\\/g, '/')
      .split(/[\s/]+/)
      .map((item) => item.trim())
      .filter(Boolean);

    const rawTokens = parts.length > 0 ? parts : [value];

    rawTokens.forEach((item) => {
      tokenSet.add(item);

      const withoutDot = item.replace(/^\.+/, '');

      if (withoutDot) {
        tokenSet.add(withoutDot);
      }
    });

    const compactValue = value.replace(/[\s/_.-]+/g, '');

    if (compactValue && compactValue !== value) {
      tokenSet.add(compactValue);
    }

    return Array.from(tokenSet)
      .map((item) => item.trim())
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
  };

  const renderSearchNameHighlightText = (textValue: string, query: string = '') => {
    const value = String(textValue || '');
    const tokens = getSearchNameHighlightTokens(query);

    if (!value || tokens.length === 0) {
      return value;
    }

    const lowerValue = value.toLowerCase();
    const ranges: Array<{ start: number; end: number }> = [];

    tokens.forEach((token) => {
      const lowerToken = token.toLowerCase();

      if (!lowerToken) return;

      let start = 0;

      while (start < lowerValue.length) {
        const index = lowerValue.indexOf(lowerToken, start);

        if (index === -1) break;

        ranges.push({
          start: index,
          end: index + lowerToken.length,
        });
        start = index + Math.max(1, lowerToken.length);
      }
    });

    if (ranges.length === 0) {
      return value;
    }

    const mergedRanges: Array<{ start: number; end: number }> = [];

    ranges
      .sort((a, b) => (a.start === b.start ? b.end - a.end : a.start - b.start))
      .forEach((range) => {
        const lastRange = mergedRanges[mergedRanges.length - 1];

        if (!lastRange || range.start >= lastRange.end) {
          mergedRanges.push(range);
        } else if (range.end > lastRange.end) {
          lastRange.end = range.end;
        }
      });

    const nodes: React.ReactNode[] = [];
    let cursor = 0;

    mergedRanges.forEach((range, index) => {
      if (range.start > cursor) {
        nodes.push(value.slice(cursor, range.start));
      }

      nodes.push(
        <mark
          key={`${range.start}-${range.end}-${index}`}
          style={{
            padding: '0 1px',
            borderRadius: 2,
            color: 'inherit',
            background: 'var(--vscode-editor-findMatchHighlightBackground, rgba(234, 179, 8, 0.35))',
          }}
        >
          {value.slice(range.start, range.end)}
        </mark>,
      );
      cursor = range.end;
    });

    if (cursor < value.length) {
      nodes.push(value.slice(cursor));
    }

    return nodes;
  };

  const normalizeFileNameSearchValue = (value: string) => {
    return String(value || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
      .toLowerCase();
  };

  /**
   * @description 获取名称搜索结果相对当前搜索根目录的路径
   *
   * 新版扩展端会直接返回 relativePath；这里保留路径推导作为兼容，
   * 确保只复制当前前端文件时也可以修正旧版扩展端返回的宽泛结果。
   */
  const getFileNameSearchRelativePath = (item: DirChild, searchRootPath: string) => {
    const responseRelativePath = normalizeFileNameSearchValue(String((item as DirChild & { relativePath?: string }).relativePath || ''));

    if (responseRelativePath) {
      return responseRelativePath;
    }

    const normalizedItemPath = normalizePatchPath(item.path || '');
    const normalizedRootPath = normalizePatchPath(searchRootPath || '');

    if (normalizedItemPath && normalizedRootPath) {
      if (normalizedItemPath === normalizedRootPath) {
        return normalizeFileNameSearchValue(item.name);
      }

      const rootPathWithSlash = normalizedRootPath.endsWith('/') ? normalizedRootPath : `${normalizedRootPath}/`;

      if (normalizedItemPath.startsWith(rootPathWithSlash)) {
        return normalizeFileNameSearchValue(normalizedItemPath.slice(rootPathWithSlash.length));
      }
    }

    return normalizeFileNameSearchValue(item.name);
  };

  /**
   * @description 判断文件、文件夹名称或路径片段是否真正符合名称搜索
   *
   * 单段关键词只匹配当前项名称，避免搜索 `src` 时把 `src` 目录下的
   * app.module.ts 等所有后代误判为独立搜索结果。
   *
   * 包含 `/` 的关键词允许搜索路径片段，但命中范围必须延伸到当前项名称：
   * - `src/modules` 可以命中 modules 文件夹；
   * - `modules/app` 可以命中 src/modules/app.module.ts；
   * - `src` 不会仅因为文件位于 src 目录内就命中 app.module.ts。
   */
  const isFileNameSearchResultMatched = (item: DirChild, query: string, searchRootPath: string) => {
    const normalizedQuery = normalizeFileNameSearchValue(query);

    if (!normalizedQuery) {
      return false;
    }

    const normalizedName = normalizeFileNameSearchValue(item.name);

    if (normalizedName.includes(normalizedQuery)) {
      return true;
    }

    if (!normalizedQuery.includes('/')) {
      return false;
    }

    const relativePath = getFileNameSearchRelativePath(item, searchRootPath);
    const currentNameStartIndex = relativePath.lastIndexOf('/') + 1;
    let matchIndex = relativePath.indexOf(normalizedQuery);

    while (matchIndex !== -1) {
      if (matchIndex + normalizedQuery.length > currentNameStartIndex) {
        return true;
      }

      matchIndex = relativePath.indexOf(normalizedQuery, matchIndex + 1);
    }

    return false;
  };

  const renderDiagnosticsBadge = (item: any) => {
    const diagnostics = getDiagnosticSummary(item);

    if (!diagnostics.errors && !diagnostics.warnings) {
      return null;
    }

    return (
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          marginLeft: 6,
          flexShrink: 0,
          fontSize: 11,
          lineHeight: '14px',
          fontVariantNumeric: 'tabular-nums',
        }}
        title={getDiagnosticsTitle(item)}
      >
        {diagnostics.errors > 0 && (
          <span
            style={{
              minWidth: 14,
              height: 14,
              padding: '0 4px',
              boxSizing: 'border-box',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              borderRadius: 999,
              color: 'var(--vscode-editorError-foreground)',
              background: 'color-mix(in srgb, var(--vscode-editorError-foreground) 18%, transparent)',
            }}
          >
            {diagnostics.errors}
          </span>
        )}

        {diagnostics.warnings > 0 && (
          <span
            style={{
              minWidth: 14,
              height: 14,
              padding: '0 4px',
              boxSizing: 'border-box',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              borderRadius: 999,
              color: 'var(--vscode-editorWarning-foreground)',
              background: 'color-mix(in srgb, var(--vscode-editorWarning-foreground) 18%, transparent)',
            }}
          >
            {diagnostics.warnings}
          </span>
        )}
      </span>
    );
  };

  const getFallbackProjectName = (pathValue: string) => {
    const clean = decodeURIComponent(pathValue.split('?')[0]).replace(/\\/g, '/');
    const parts = clean.split('/').filter(Boolean);

    return parts[parts.length - 1] || '未知项目';
  };

  const isPathInside = (childPath: string, parentPath: string) => {
    if (!childPath || !parentPath) return false;

    const child = childPath.split('?')[0].replace(/\\/g, '/').replace(/\/+$/, '');
    const parent = parentPath.split('?')[0].replace(/\\/g, '/').replace(/\/+$/, '');
    const parentWithSlash = parent.endsWith('/') ? parent : `${parent}/`;

    return child === parent || child.startsWith(parentWithSlash);
  };

  // const isPathDescendant = (childPath: string, parentPath: string) => {
  //   if (!childPath || !parentPath) return false;

  //   const child = childPath.split('?')[0].replace(/\\/g, '/').replace(/\/+$/, '');
  //   const parent = parentPath.split('?')[0].replace(/\\/g, '/').replace(/\/+$/, '');
  //   const parentWithSlash = parent.endsWith('/') ? parent : `${parent}/`;

  //   return child.startsWith(parentWithSlash);
  // };

  const cacheNormalDirChildrenBeforeFocus = (rootPath: string) => {
    const snapshot: Record<string, DirChild[]> = {};
    Object.keys(dirChildrenRef.current).forEach((key) => {
      if (isPathInside(key, rootPath)) {
        snapshot[key] = dirChildrenRef.current[key];
      }
    });
    normalDirChildrenBeforeFocusRef.current = snapshot;
  };

  const getProjectNameByPath = (pathValue: string) => {
    const activeFocusRootPath = focusRootPathRef.current;
    const activeFocusRootName = focusRootNameRef.current;

    if (isFocusModeRef.current && activeFocusRootPath && isPathInside(pathValue, activeFocusRootPath)) {
      return activeFocusRootName || getFallbackProjectName(activeFocusRootPath);
    }

    const currentWorkspaceValue = currentWorkspaceRef.current;

    if (currentWorkspaceValue && isPathInside(pathValue, currentWorkspaceValue.fsPath)) {
      return currentWorkspaceValue.customName || currentWorkspaceValue.name || getFallbackProjectName(currentWorkspaceValue.fsPath);
    }

    const project = projectsRef.current.find((item) => isPathInside(pathValue, item.fsPath));

    return project?.customName || project?.name || getFallbackProjectName(pathValue);
  };

  const collapseAllFolders = (options?: { clearChildren?: boolean }) => {
    /**
     * 收起所有文件夹后，短时间内忽略自动 revealPath。
     *
     * 原因：
     * - 退出专注模式 / 切换分支刷新时，会主动收起所有目录；
     * - VS Code 当前激活编辑器或“在项目中定位”的自动同步，可能马上再发 revealPath；
     * - revealPath 会把父级目录重新展开，导致外面的当前项目又被打开。
     */
    collapseRevealGuardUntilRef.current = Date.now() + 800;

    const emptyExpandedPaths = new Set<string>();
    const emptyLoadingPaths = new Set<string>();

    expandedPathsRef.current = emptyExpandedPaths;
    autoScrollTarget.current = null;

    setExpandedPaths(emptyExpandedPaths);
    setLoadingPaths(emptyLoadingPaths);

    if (options?.clearChildren !== false) {
      const emptyChildren: Record<string, DirChild[]> = {};

      dirChildrenRef.current = emptyChildren;
      normalDirChildrenBeforeFocusRef.current = {};
      setDirChildren(emptyChildren);
    }
  };

  const enterFocusMode = (
    payload: ContextMenuPayload,
    options?: {
      targetPath?: string;
      title?: string;
      locked?: boolean;
    },
  ) => {
    const currentWorkspaceValue = currentWorkspace;
    const targetPath = options?.targetPath || currentWorkspaceValue?.fsPath || payload.path;
    const title = options?.title || currentWorkspaceValue?.customName || currentWorkspaceValue?.name || payload.customName || payload.originalName || payload.name || '当前项目';

    if (!targetPath) {
      return;
    }

    cacheNormalDirChildrenBeforeFocus(targetPath);

    const focusRefreshPaths = Array.from(new Set([targetPath, ...Array.from(expandedPathsRef.current).filter((itemPath) => !!itemPath && isPathInside(itemPath, targetPath))]));

    const nextSearchTargetProject: ContextMenuPayload = {
      ...payload,
      path: targetPath,
      name: title,
      projectName: title,
      isActiveProject: true,
    };

    /**
     * 进入专注模式后会立刻发起 readFocusDir。
     * 必须先同步更新 ref，避免异步 setState 尚未提交时，
     * 已返回的 readDirResult 被旧闭包里的 isFocusMode=false 误丢弃，
     * 从而导致目录树一直停留在「正在读取目录...」。
     */
    isSearchModeRef.current = true;
    isFocusModeRef.current = true;
    isFocusLockedRef.current = !!options?.locked;
    focusRootPathRef.current = targetPath;
    focusRootNameRef.current = title;
    searchTargetProjectRef.current = nextSearchTargetProject;

    setSearchTargetProject(nextSearchTargetProject);
    setIsSearchMode(true);
    setIsFocusMode(true);
    setIsFocusLocked(!!options?.locked);
    setFocusRootPath(targetPath);
    setFocusRootName(title);
    setFolderSearchQuery('');
    setFolderSearchResults([]);
    setFolderSearchTotalMatches(0);
    setFileNameSearchResults([]);
    setFolderSearchError('');
    setCurrentActiveMatch(0);

    setExpandedPaths((prev) => {
      const next = new Set(prev);
      next.add(targetPath);
      expandedPathsRef.current = next;
      return next;
    });

    setLoadingPaths((prev) => {
      const next = new Set(prev);

      focusRefreshPaths.forEach((itemPath) => {
        next.add(itemPath);
      });

      return next;
    });

    focusRefreshPaths.forEach((itemPath) => {
      vscode.postMessage({
        type: 'readFocusDir',
        fsPath: itemPath,
        projectName: title,
        focusOnly: true,
        forceRefresh: true,
      });
    });
  };

  const lockCurrentFocusMode = () => {
    if (!isFocusMode || isFocusLocked) {
      return;
    }

    const targetPath = focusRootPath;
    const title = focusRootName || getProjectNameByPath(targetPath) || '当前项目';

    if (!targetPath) {
      return;
    }

    setIsFocusLocked(true);

    vscode.postMessage({
      type: 'setFocusLock',
      fsPath: targetPath,
      name: title,
    });
  };

  const exitLockedFocusMode = () => {
    if (!isFocusLocked) {
      exitSearchOrFocusMode();
      return;
    }

    /**
     * 锁定模式退出确认必须用 VS Code 原生二次确认弹窗。
     * Webview 里的 window.confirm 在 VS Code 中表现不稳定，也不是 VS Code 风格。
     */
    vscode.postMessage({
      type: 'confirmExitFocusLock',
    });
  };

  const { lineStartIndexMap, totalMatches, flatMatchesList } = useMemo(() => {
    const map = new Map<string, number>();
    const list: {
      fileIndex: number;
      matchIndex: number;
      lineGlobalIndex: number;
      fullPath: string;
      lineNum: number;
    }[] = [];

    let idx = 0;

    if (!folderSearchQuery || folderSearchType === 'name') {
      return {
        lineStartIndexMap: map,
        totalMatches: 0,
        flatMatchesList: list,
      };
    }

    const safeQuery = folderSearchQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`(${safeQuery})`, 'gi');

    folderSearchResults.forEach((res, fileIndex) => {
      const fileMatchCount = Number((res as any).matchCount || (res as any).totalMatches) || 0;
      let fileLineCount = 0;
      let fileOccurrenceCount = 0;

      res.matches.forEach((m: SearchMatch, matchIndex: number) => {
        const startIdx = idx;
        map.set(`${fileIndex}-${matchIndex}`, startIdx);

        const responseMatchCount = Number((m as any).count) || 0;
        let occurrencesCount = 0;

        if (responseMatchCount > 0) {
          occurrencesCount = responseMatchCount;
        } else {
          const parts = m.text.split(regex);

          parts.forEach((part: string) => {
            if (part.toLowerCase() === folderSearchQuery.toLowerCase()) {
              occurrencesCount++;
            }
          });
        }

        const count = Math.max(1, occurrencesCount);

        fileLineCount++;
        fileOccurrenceCount += count;

        for (let k = 0; k < count; k++) {
          list.push({
            fileIndex,
            matchIndex,
            lineGlobalIndex: startIdx,
            fullPath: res.fullPath,
            lineNum: m.line,
          });
        }

        idx += count;
      });

      /**
       * 兜底：
       * 如果后端返回了文件级总匹配数，但 matches[].count 没有被旧前端/旧数据带上，
       * 这里把差额补到最后一行，避免顶部总数仍然停留在“命中行数”。
       */
      const missingCount = fileMatchCount > fileOccurrenceCount ? fileMatchCount - fileOccurrenceCount : 0;
      const lastMatchIndex = Math.max(0, fileLineCount - 1);

      for (let k = 0; k < missingCount; k++) {
        list.push({
          fileIndex,
          matchIndex: lastMatchIndex,
          lineGlobalIndex: idx,
          fullPath: res.fullPath,
          lineNum: res.matches[lastMatchIndex]?.line || 1,
        });

        idx++;
      }
    });

    const responseTotalMatches = Number(folderSearchTotalMatches) || 0;
    const safeTotalMatches = Math.max(idx, responseTotalMatches);

    return {
      lineStartIndexMap: map,
      totalMatches: safeTotalMatches,
      flatMatchesList: list,
    };
  }, [folderSearchResults, folderSearchQuery, folderSearchType, folderSearchTotalMatches]);

  const requestSilentFolderSearchRefresh = () => {
    if (!isSearchModeRef.current) return;
    if (!searchTargetProjectRef.current) return;
    if (!folderSearchQueryRef.current.trim()) return;

    silentSearchRefreshRef.current = true;
    setSearchRefreshVersion((prev) => prev + 1);
  };

  const isChangedPathRelatedToCurrentSearch = (changedPaths: string[]) => {
    const searchTarget = searchTargetProjectRef.current;

    if (!searchTarget?.path) {
      return false;
    }

    const normalizedTarget = normalizePatchPath(searchTarget.path);

    return changedPaths.some((itemPath) => {
      const normalizedChangedPath = normalizePatchPath(itemPath);

      if (!normalizedChangedPath) {
        return false;
      }

      if (normalizedTarget && (normalizedChangedPath === normalizedTarget || normalizedChangedPath.startsWith(`${normalizedTarget}/`))) {
        return true;
      }

      return folderSearchResultsRef.current.some((item) => {
        const resultPath = normalizePatchPath(item.fullPath || item.file || '');

        return !!resultPath && resultPath === normalizedChangedPath;
      });
    });
  };

  const replaceDirectoryChildren = (pathKey: string, children: DirChild[]) => {
    const previousChildren = dirChildrenRef.current[pathKey] || [];
    const currentChildPaths = new Set(children.map((child) => normalizePatchPath(child.path)));
    const removedFolderPaths = previousChildren.filter((child) => child.isFolder && !currentChildPaths.has(normalizePatchPath(child.path))).map((child) => child.path);
    const next = {
      ...dirChildrenRef.current,
      [pathKey]: children,
    };

    if (removedFolderPaths.length > 0) {
      Object.keys(next).forEach((cachedPath) => {
        if (removedFolderPaths.some((removedPath) => isPathInside(cachedPath, removedPath))) {
          delete next[cachedPath];
        }
      });

      setExpandedPaths((prev) => {
        const nextExpanded = new Set(prev);

        Array.from(nextExpanded).forEach((expandedPath) => {
          if (removedFolderPaths.some((removedPath) => isPathInside(expandedPath, removedPath))) {
            nextExpanded.delete(expandedPath);
          }
        });

        expandedPathsRef.current = nextExpanded;
        return nextExpanded;
      });

      setLoadingPaths((prev) => {
        const nextLoading = new Set(prev);

        Array.from(nextLoading).forEach((loadingPath) => {
          if (removedFolderPaths.some((removedPath) => isPathInside(loadingPath, removedPath))) {
            nextLoading.delete(loadingPath);
          }
        });

        return nextLoading;
      });
    }

    dirChildrenRef.current = next;
    setDirChildren(next);
  };

  useEffect(() => {
    const handleMessage = (e: MessageEvent) => {
      const msg = e.data as Record<string, unknown>;

      if (msg.type === 'updateProjects') {
        const data = (msg.data as Project[]) || [];
        const currentWorkspaceValue = (msg.currentWorkspace as Project) || null;
        const focusLock =
          (msg.focusLock as {
            enabled?: boolean;
            active?: boolean;
            fsPath?: string;
            name?: string;
          }) || null;

        projectsRef.current = data;
        currentWorkspaceRef.current = currentWorkspaceValue;

        setProjects(data);
        setCurrentUri((msg.currentUriStr as string) || '');
        setLastOpenedPath((msg.lastOpenedPath as string) || '');
        setCurrentWorkspace(currentWorkspaceValue);
        setIsInitLoading(false);

        if (msg.activeFilePath) {
          const activeFilePath = msg.activeFilePath as string;

          activeFilePathRef.current = activeFilePath;
          selectedPathRef.current = activeFilePath;
          setSelectedPath(activeFilePath);
        }

        const isLockedWorkspace = !!(focusLock?.enabled && focusLock.active);
        // 只在首次收到当前项目时默认进入，手动返回后刷新列表不会重新进入。
        const shouldEnterDefaultFocus = !hasInitializedDefaultFocusRef.current && !!currentWorkspaceValue?.fsPath;

        if (currentWorkspaceValue?.fsPath) {
          hasInitializedDefaultFocusRef.current = true;
        }

        if ((isLockedWorkspace || shouldEnterDefaultFocus) && currentWorkspaceValue?.fsPath) {
          setIsFocusLocked(isLockedWorkspace);

          if (!isFocusModeRef.current && !searchReturnStateRef.current) {
            enterFocusMode(
              {
                path: currentWorkspaceValue.fsPath,
                name: (isLockedWorkspace && focusLock?.name) || currentWorkspaceValue.name,
                projectName: (isLockedWorkspace && focusLock?.name) || currentWorkspaceValue.name,
                originalName: currentWorkspaceValue.name,
                customName: currentWorkspaceValue.customName,
                isActiveProject: true,
                isRemote: currentWorkspaceValue.fsPath.startsWith('vscode-vfs://') || currentWorkspaceValue.fsPath.startsWith('http'),
              },
              {
                targetPath: currentWorkspaceValue.fsPath,
                title: (isLockedWorkspace && focusLock?.name) || currentWorkspaceValue.customName || currentWorkspaceValue.name || '当前项目',
                locked: isLockedWorkspace,
              },
            );
          }
        } else if (!isFocusModeRef.current) {
          setIsFocusLocked(false);
        }

        setBranchMap((prev) => {
          const newMap = { ...prev };
          const validPaths = new Set(data.map((p) => p.fsPath));

          if (msg.currentUriStr) {
            validPaths.add(msg.currentUriStr as string);
          }

          Object.keys(newMap).forEach((key) => {
            if (!validPaths.has(key)) {
              delete newMap[key];
            }
          });

          data.forEach((p: Project) => {
            if (p.branch) {
              newMap[p.fsPath] = p.branch;
            }
          });

          return newMap;
        });
      } else if (msg.type === 'metadataPatch') {
        const items = (msg.items as MetadataPatchItem[]) || [];
        const patchMap = new Map<string, MetadataPatchItem>();

        items.forEach((item) => {
          const key = normalizePatchPath(item.path);

          if (key) {
            patchMap.set(key, item);
          }
        });

        if (patchMap.size === 0) return;

        setProjects((prev) => prev.map((project) => applyMetadataPatchToItem(project as any, patchMap) as Project));
        setCurrentWorkspace((prev) => (prev ? (applyMetadataPatchToItem(prev as any, patchMap) as Project) : prev));
        setFileNameSearchResults((prev) => prev.map((item) => applyMetadataPatchToItem(item as any, patchMap) as DirChild));
        setFolderSearchResults((prev) => prev.map((item) => applyMetadataPatchToItem(item as any, patchMap) as SearchResult));
        setDirChildren((prev) => {
          const next: Record<string, DirChild[]> = {};

          Object.keys(prev).forEach((key) => {
            next[key] = prev[key].map((item) => applyMetadataPatchToItem(item as any, patchMap) as DirChild);
          });

          return next;
        });
      } else if (msg.type === 'focusLockExitConfirmed') {
        setIsFocusLocked(false);
        exitSearchOrFocusMode();
      } else if (msg.type === 'collapseAllDirs') {
        if (isFocusModeRef.current && focusRootPathRef.current) {
          const targetPath = focusRootPathRef.current;
          const targetTitle = focusRootNameRef.current || getProjectNameByPath(targetPath) || '当前项目';
          const nextExpandedPaths = new Set([targetPath]);
          const nextLoadingPaths = new Set([targetPath]);

          collapseRevealGuardUntilRef.current = Date.now() + 800;
          expandedPathsRef.current = nextExpandedPaths;

          setExpandedPaths(nextExpandedPaths);
          setLoadingPaths(nextLoadingPaths);

          if ((msg as any).clearChildren !== false) {
            const nextDirChildren: Record<string, DirChild[]> = {};

            dirChildrenRef.current = nextDirChildren;
            normalDirChildrenBeforeFocusRef.current = {};
            setDirChildren(nextDirChildren);
          }

          requestReadDir(targetPath, targetTitle, true);
          return;
        }

        collapseAllFolders({
          clearChildren: (msg as any).clearChildren !== false,
        });
      } else if (msg.type === 'activeEditorChanged') {
        const activeFilePath = msg.fsPath as string;

        activeFilePathRef.current = activeFilePath;
        selectedPathRef.current = activeFilePath;
        setSelectedPath(activeFilePath);
      } else if (msg.type === 'beginCreateFileInFocusMode') {
        beginCreateEntityFromFocusSelection('file');
      } else if (msg.type === 'beginCreateFolderInFocusMode') {
        beginCreateEntityFromFocusSelection('folder');
      } else if (msg.type === 'copyFileEntityResult') {
        setCopiedFilePath(String(msg.fsPath || ''));
      } else if (msg.type === 'pendingCreateBlurConfirmResult') {
        handlePendingCreateBlurConfirmResult(msg.action as string);
      } else if (msg.type === 'pendingRenameBlurConfirmResult') {
        handlePendingRenameBlurConfirmResult(msg.action as string);
      } else if (msg.type === 'searchContentChanged') {
        const changedPaths = ((msg.paths as string[]) || []).filter(Boolean);

        if (changedPaths.length > 0 && folderSearchTypeRef.current === 'content' && isChangedPathRelatedToCurrentSearch(changedPaths)) {
          requestSilentFolderSearchRefresh();
        }
      } else if (msg.type === 'updateBranchTag') {
        setBranchMap((prev) => ({
          ...prev,
          [msg.fsPath as string]: msg.branch as string,
        }));
      } else if (msg.type === 'readDirResult') {
        const pathKey = msg.fsPath as string;
        const children = (msg.children as DirChild[]) || [];
        const focusOnly = !!msg.focusOnly;
        const suspendedFocusState = searchReturnStateRef.current;
        const activeFocusRootPath = isFocusModeRef.current
          ? focusRootPathRef.current
          : suspendedFocusState?.isFocusMode
            ? suspendedFocusState.focusRootPath
            : '';

        setLoadingPaths((prev) => {
          const n = new Set(prev);
          n.delete(pathKey);
          return n;
        });

        /**
         * 临时进入内容搜索时，仍接收上一层专注树的目录结果。
         * 这里必须读 ref，而不是 effect 闭包里的旧 isFocusMode / focusRootPath：
         * 打开项目自动进入专注模式时，readFocusDir 常在 setState 提交前返回，
         * 旧闭包会把结果丢掉，界面就会一直停在「正在读取目录...」。
         */
        if (focusOnly) {
          if (!activeFocusRootPath || !isPathInside(pathKey, activeFocusRootPath)) {
            return;
          }

          replaceDirectoryChildren(pathKey, children);
          continueRecursiveFolderExpand(pathKey, children);

          return;
        }

        replaceDirectoryChildren(pathKey, children);
        continueRecursiveFolderExpand(pathKey, children);
      } else if (msg.type === 'deleteFileEntityResult') {
        const deletedPath = msg.fsPath as string;
        const parentPath = msg.parentPath as string;

        setExpandedPaths((prev) => {
          const next = new Set(prev);

          Array.from(next).forEach((itemPath) => {
            if (isPathInside(itemPath, deletedPath)) {
              next.delete(itemPath);
            }
          });

          return next;
        });

        setLoadingPaths((prev) => {
          const next = new Set(prev);

          Array.from(next).forEach((itemPath) => {
            if (isPathInside(itemPath, deletedPath)) {
              next.delete(itemPath);
            }
          });

          return next;
        });

        setDirChildren((prev) => {
          const next = { ...prev };

          Object.keys(next).forEach((key) => {
            if (isPathInside(key, deletedPath)) {
              delete next[key];
            }
          });

          if (next[parentPath]) {
            next[parentPath] = next[parentPath].filter((item) => !isPathInside(item.path, deletedPath));
          }

          return next;
        });

        setSelectedPath((prev) => {
          if (isPathInside(prev, deletedPath)) {
            return parentPath;
          }

          return prev;
        });
      } else if (msg.type === 'createFileEntityResult' || msg.type === 'createFolderEntityResult') {
        const createdPath = msg.fsPath as string;
        const parentPath = msg.parentPath as string;
        const createdFolder = msg.type === 'createFolderEntityResult';

        setPendingCreateEntity(null);
        setPendingCreateName('');
        setSelectedPath(createdPath);
        setExpandedPaths((prev) => {
          const next = new Set(prev);

          if (createdFolder) {
            Array.from(next).forEach((itemPath) => {
              if (isPathInside(itemPath, createdPath)) {
                next.delete(itemPath);
              }
            });
          }

          next.add(parentPath);
          expandedPathsRef.current = next;
          return next;
        });
        setLoadingPaths((prev) => {
          const next = new Set(prev);

          if (createdFolder) {
            Array.from(next).forEach((itemPath) => {
              if (isPathInside(itemPath, createdPath)) {
                next.delete(itemPath);
              }
            });
          }

          next.add(parentPath);
          return next;
        });
        setDirChildren((prev) => {
          if (!createdFolder) return prev;

          const next = { ...prev };

          Object.keys(next).forEach((pathKey) => {
            if (isPathInside(pathKey, createdPath)) {
              delete next[pathKey];
            }
          });

          dirChildrenRef.current = next;
          return next;
        });

        vscode.postMessage({
          type: 'readDir',
          fsPath: parentPath,
          projectName: getProjectNameByPath(parentPath),
          forceRefresh: true,
        });
      } else if (msg.type === 'renameFileEntityResult') {
        const sourcePath = msg.sourcePath as string;
        const targetPath = msg.targetPath as string;
        const parentPath = msg.parentPath as string;
        const targetName = msg.name as string;

        setPendingRenameEntity(null);
        setPendingRenameName('');
        setSelectedPath(targetPath);

        setExpandedPaths((prev) => {
          const next = new Set<string>();

          prev.forEach((itemPath) => {
            if (isSameTreePath(itemPath, sourcePath)) {
              next.add(targetPath);
              return;
            }

            if (isPathInside(itemPath, sourcePath)) {
              return;
            }

            next.add(itemPath);
          });

          next.add(parentPath);
          return next;
        });

        setDirChildren((prev) => {
          const next = { ...prev };

          Object.keys(next).forEach((key) => {
            if (isPathInside(key, sourcePath)) {
              delete next[key];
            }
          });

          if (next[parentPath]) {
            next[parentPath] = next[parentPath].map((item) => {
              if (item.path !== sourcePath) {
                return item;
              }

              return {
                ...item,
                path: targetPath,
                name: targetName || item.name,
              };
            });
          }

          return next;
        });

        setLoadingPaths((prev) => new Set(prev).add(parentPath));
        vscode.postMessage({
          type: 'readDir',
          fsPath: parentPath,
          projectName: getProjectNameByPath(parentPath),
          forceRefresh: true,
        });
      } else if (msg.type === 'moveFileEntityResult') {
        const sourcePath = msg.sourcePath as string;
        const targetPath = msg.targetPath as string;
        const oldParentPath = msg.oldParentPath as string;
        const targetParentPath = msg.targetParentPath as string;

        setDraggingEntity(null);
        setDragOverPath('');
        setInvalidDragOverPath('');
        setSelectedPath(targetPath);

        setExpandedPaths((prev) => {
          const next = new Set(prev);

          Array.from(next).forEach((itemPath) => {
            if (isPathInside(itemPath, sourcePath)) {
              next.delete(itemPath);
            }
          });

          next.add(targetParentPath);
          return next;
        });

        setDirChildren((prev) => {
          const next = { ...prev };

          Object.keys(next).forEach((key) => {
            if (isPathInside(key, sourcePath)) {
              delete next[key];
            }
          });

          if (next[oldParentPath]) {
            next[oldParentPath] = next[oldParentPath].filter((item) => item.path !== sourcePath);
          }

          return next;
        });

        [oldParentPath, targetParentPath].forEach((pathValue) => {
          if (!pathValue) return;

          setLoadingPaths((prev) => new Set(prev).add(pathValue));
          vscode.postMessage({
            type: 'readDir',
            fsPath: pathValue,
            projectName: getProjectNameByPath(pathValue),
            forceRefresh: true,
          });
        });
      } else if (msg.type === 'pasteFileEntityResult') {
        const targetFolderPath = msg.targetFolderPath as string;
        const pastedPath = msg.fsPath as string;

        if (!targetFolderPath || !pastedPath) return;

        setSelectedPath(pastedPath);
        setExpandedPaths((prev) => {
          const next = new Set(prev);

          next.add(targetFolderPath);
          expandedPathsRef.current = next;
          return next;
        });
        setLoadingPaths((prev) => new Set(prev).add(targetFolderPath));
        vscode.postMessage({
          type: 'readDir',
          fsPath: targetFolderPath,
          projectName: getProjectNameByPath(targetFolderPath),
          forceRefresh: true,
        });
      } else if (msg.type === 'importExternalFilesResult') {
        const targetFolderPath = msg.targetFolderPath as string;

        if (!targetFolderPath) return;

        setSelectedPath(targetFolderPath);
        setExpandedPaths((prev) => {
          const next = new Set(prev);

          next.add(targetFolderPath);
          expandedPathsRef.current = next;
          return next;
        });
        setLoadingPaths((prev) => new Set(prev).add(targetFolderPath));
        vscode.postMessage({
          type: 'readDir',
          fsPath: targetFolderPath,
          projectName: getProjectNameByPath(targetFolderPath),
          forceRefresh: true,
        });
      } else if (msg.type === 'refreshExpandedDirs') {
        requestSilentFolderSearchRefresh();

        const activeFocusRootPath = focusRootPathRef.current;
        const candidatePaths = Array.from(
          new Set([...(isFocusModeRef.current && activeFocusRootPath ? [activeFocusRootPath] : []), ...Array.from(expandedPathsRef.current)]),
        );
        const expandedList = candidatePaths.filter((itemPath) => {
          if (!itemPath) return false;

          const isFocusRoot = isFocusModeRef.current && activeFocusRootPath && isSameTreePath(itemPath, activeFocusRootPath);

          if (isFocusRoot) {
            return true;
          }

          const hasParentLoaded = Object.keys(dirChildrenRef.current).some((parentPath) => {
            const children = dirChildrenRef.current[parentPath] || [];

            return children.some((child) => child.path === itemPath);
          });

          const isRootProject = projectsRef.current.some((project) => project.fsPath === itemPath);
          const isCurrentWorkspaceRoot = currentWorkspaceRef.current?.fsPath === itemPath;

          return hasParentLoaded || isRootProject || isCurrentWorkspaceRoot;
        });

        if (expandedList.length === 0) {
          return;
        }

        setLoadingPaths((prev) => {
          const next = new Set(prev);
          const forceRefresh = (msg as any).forceRefresh !== false;

          expandedList.forEach((itemPath) => {
            if (forceRefresh || !dirChildrenRef.current[itemPath]) {
              next.add(itemPath);
            }
          });

          return next;
        });

        expandedList.forEach((itemPath) => {
          requestReadDir(itemPath, getProjectNameByPath(itemPath), true);
        });
      } else if (msg.type === 'searchFolderResult') {
        if (typeof msg.requestId === 'number' && msg.requestId !== activeSearchRequestIdRef.current) {
          return;
        }

        const responseMode = pendingSearchResponseModeRef.current;
        const isDone = msg.done !== false;
        const shouldReset = Boolean(msg.reset);
        const shouldAppend = Boolean(msg.append);
        const incomingResults = (msg.results as SearchResult[]) || [];

        if (msg.error) {
          setFolderSearchError(msg.error as string);
          setFolderSearchResults([]);
          setFolderSearchTotalMatches(0);
          pendingSilentResultsRef.current.results = [];
        } else if (responseMode === 'silent') {
          setFolderSearchError('');
          if (isDone) {
            const accumulated = mergeContentSearchResults(pendingSilentResultsRef.current.results, incomingResults);
            setFolderSearchResults(accumulated);
            setFolderSearchTotalMatches(Number((msg as any).totalMatches) || 0);
            pendingSilentResultsRef.current.results = [];
            pendingSearchResponseModeRef.current = 'normal';
            setIsSearchingFolder(false);
          } else {
            pendingSilentResultsRef.current.results = mergeContentSearchResults(pendingSilentResultsRef.current.results, incomingResults);
          }
        } else {
          setFolderSearchError('');
          setFolderSearchResults((prev) => {
            if (shouldReset) return mergeContentSearchResults([], incomingResults);
            if (shouldAppend) return mergeContentSearchResults(prev, incomingResults);

            return mergeContentSearchResults([], incomingResults);
          });
          setFolderSearchTotalMatches(Number((msg as any).totalMatches) || 0);

          if (shouldReset) {
            setCurrentActiveMatch(0);
          }
        }

        if (isDone && responseMode !== 'silent') {
          pendingSearchResponseModeRef.current = 'normal';
          setIsSearchingFolder(false);
        }
      } else if (msg.type === 'searchFileNameResult') {
        if (typeof msg.requestId === 'number' && msg.requestId !== activeSearchRequestIdRef.current) {
          return;
        }

        const responseMode = pendingSearchResponseModeRef.current;
        const isDone = msg.done !== false;
        const shouldReset = Boolean(msg.reset);
        const shouldAppend = Boolean(msg.append);
        const searchQuery = folderSearchQueryRef.current;
        const searchRootPath = searchTargetProjectRef.current?.path || '';
        const incomingResults = ((msg.results as DirChild[]) || []).filter((item) => {
          return isFileNameSearchResultMatched(item, searchQuery, searchRootPath);
        });

        if (msg.error) {
          setFolderSearchError(msg.error as string);
          setFileNameSearchResults([]);
          pendingSilentResultsRef.current.fileNameResults = [];
        } else if (responseMode === 'silent') {
          setFolderSearchTotalMatches(0);
          setFolderSearchError('');
          if (isDone) {
            const accumulated = mergeFileNameSearchResults(pendingSilentResultsRef.current.fileNameResults, incomingResults);
            setFileNameSearchResults(accumulated);
            pendingSilentResultsRef.current.fileNameResults = [];
            pendingSearchResponseModeRef.current = 'normal';
            setIsSearchingFolder(false);
          } else {
            pendingSilentResultsRef.current.fileNameResults = mergeFileNameSearchResults(pendingSilentResultsRef.current.fileNameResults, incomingResults);
          }
        } else {
          setFolderSearchTotalMatches(0);
          setFolderSearchError('');
          setFileNameSearchResults((prev) => {
            if (shouldReset) return mergeFileNameSearchResults([], incomingResults);
            if (shouldAppend) return mergeFileNameSearchResults(prev, incomingResults);

            return mergeFileNameSearchResults([], incomingResults);
          });
        }

        if (isDone && responseMode !== 'silent') {
          pendingSearchResponseModeRef.current = 'normal';
          setIsSearchingFolder(false);
        }
      } else if (msg.type === 'revealPath') {
        /**
         * 刚刚执行过“收起所有文件夹”时，不允许自动 revealPath 重新展开外层项目。
         * 这样退出专注模式后，会保持截图 2 那种所有项目都收起的状态。
         */
        if (!isSearchModeRef.current && Date.now() < collapseRevealGuardUntilRef.current) {
          return;
        }

        const { targetPath, parentPaths, projectName } = msg as any;

        activeFilePathRef.current = targetPath;
        selectedPathRef.current = targetPath;
        setSelectedPath(targetPath);
        autoScrollTarget.current = targetPath;

        /**
         * “在项目中定位”：
         * - 普通搜索模式下，主项目树 DOM 不在当前视图，需要先退出搜索视图。
         * - 专注模式下，目标文件就在专注树里，不能退出专注模式，只滚动当前专注树。
         */
        if (isSearchModeRef.current && !isFocusModeRef.current) {
          exitSearchOrFocusMode();
        }

        setExpandedPaths((prev) => {
          const next = new Set(prev);
          parentPaths.forEach((p: string) => next.add(p));
          return next;
        });

        parentPaths.forEach((p: string) => {
          if (!dirChildrenRef.current[p]) {
            setLoadingPaths((l) => new Set(l).add(p));
            vscode.postMessage({
              type: 'readDir',
              fsPath: p,
              projectName,
            });
          }
        });

        [0, 80, 180, 360, 700].forEach((delay) => {
          window.setTimeout(() => {
            scrollTreeNodeIntoView(targetPath);
          }, delay);
        });
      }
    };

    window.addEventListener('message', handleMessage);

    const handleClickOutside = () => {
      setContextMenu((prev) => ({
        ...prev,
        visible: false,
      }));
    };

    window.addEventListener('click', handleClickOutside);
    window.addEventListener('blur', handleClickOutside);

    return () => {
      window.removeEventListener('message', handleMessage);
      window.removeEventListener('click', handleClickOutside);
      window.removeEventListener('blur', handleClickOutside);
    };
    // 目录读取结果通过 ref 判断专注模式，避免旧闭包把 readFocusDir 结果丢掉。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRootPath, focusRootName, isFocusMode]);

  useEffect(() => {
    vscode.postMessage({ type: 'refresh' });
  }, []);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (selectedItemsRef.current.size === 0) return;
      const target = e.target as HTMLElement;
      // Don't clear if clicking on a tree item or context menu
      if (target.closest('[data-tree-path]') || target.closest('[data-base-context-menu-root]')) return;

      const firstPath = Array.from(selectedItemsRef.current)[0];
      const flatItems = getFocusModeFlatItems();
      const firstItem = flatItems.find((item) => item.path === firstPath);
      setSelectedItems(new Set());
      lastClickedIndexRef.current = -1;
      if (firstItem) {
        setSelectedPath(firstItem.path);
        if (firstItem.isFolder) {
          setExpandedPaths((prev) => new Set(prev).add(firstItem.path));
        } else {
          vscode.postMessage({ type: 'openFile', filePath: firstItem.path });
        }
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
    // 焦点根目录变化时重新绑定，确保扁平列表使用当前根目录。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRootPath]);

  const findTreeNodeElement = (targetPath: string): HTMLElement | null => {
    const safeId = `tree-node-${encodeURIComponent(targetPath)}`;
    const exactElement = document.getElementById(safeId);

    if (exactElement) {
      return exactElement;
    }

    const targetKey = normalizePatchPath(targetPath);

    if (!targetKey) {
      return null;
    }

    const nodes = Array.from(document.querySelectorAll<HTMLElement>('[data-tree-path]'));

    return (
      nodes.find((node) => {
        return normalizePatchPath(node.dataset.treePath || '') === targetKey;
      }) || null
    );
  };

  const getNearestScrollableElement = (element: HTMLElement): HTMLElement | null => {
    let current = element.parentElement;

    while (current) {
      const style = window.getComputedStyle(current);
      const overflowY = style.overflowY;
      const canScroll = /(auto|scroll|overlay)/.test(overflowY);

      if (canScroll && current.scrollHeight > current.clientHeight) {
        return current;
      }

      current = current.parentElement;
    }

    return null;
  };

  const scrollElementIntoVisibleArea = (element: HTMLElement) => {
    const scrollableEl = getNearestScrollableElement(element);

    if (scrollableEl) {
      const containerRect = scrollableEl.getBoundingClientRect();
      const elementRect = element.getBoundingClientRect();
      const isFullyVisible = elementRect.top >= containerRect.top && elementRect.bottom <= containerRect.bottom;

      if (isFullyVisible) {
        autoScrollTarget.current = null;
        return;
      }
    }

    element.scrollIntoView({
      behavior: 'auto',
      block: 'center',
      inline: 'nearest',
    });

    window.requestAnimationFrame(() => {
      const scrollableElement = getNearestScrollableElement(element);

      if (!scrollableElement) {
        return;
      }

      const containerRect = scrollableElement.getBoundingClientRect();
      const elementRect = element.getBoundingClientRect();
      const isVisible = elementRect.top >= containerRect.top && elementRect.bottom <= containerRect.bottom;

      if (isVisible) {
        return;
      }

      const nextScrollTop = Math.max(0, scrollableElement.scrollTop + elementRect.top - containerRect.top - (scrollableElement.clientHeight - elementRect.height) / 2);

      scrollableElement.scrollTo({
        top: nextScrollTop,
        behavior: 'auto',
      });
    });
  };

  function scrollTreeNodeIntoView(targetPath: string, retryCount: number = 0) {
    if (!targetPath) return;

    if (isSearchModeRef.current && !isFocusModeRef.current) {
      if (retryCount >= 30) return;

      window.setTimeout(() => {
        scrollTreeNodeIntoView(targetPath, retryCount + 1);
      }, 80);
      return;
    }

    const el = findTreeNodeElement(targetPath);

    if (!el) {
      if (retryCount >= 30) return;

      window.setTimeout(() => {
        scrollTreeNodeIntoView(targetPath, retryCount + 1);
      }, 80);
      return;
    }

    window.requestAnimationFrame(() => {
      scrollElementIntoVisibleArea(el);
      autoScrollTarget.current = null;
    });
  }

  const createStickyTreeItem = (node: HTMLElement, depth: number): StickyTreeItem => {
    return {
      path: node.dataset.treePath || '',
      name: node.dataset.treeName || node.dataset.treePath || '',
      isFolder: node.dataset.treeFolder === 'true',
      status: node.dataset.treeStatus || undefined,
      depth,
    };
  };

  const buildStickyTreeChain = (startNode: HTMLElement | null, nodeMap: Map<string, HTMLElement>): StickyTreeItem[] => {
    if (!startNode) return [];

    const chain: HTMLElement[] = [];
    const visited = new Set<string>();
    let current: HTMLElement | undefined = startNode;

    while (current) {
      const currentPath: string = current.dataset.treePath || '';

      if (!currentPath || visited.has(currentPath)) break;

      visited.add(currentPath);
      chain.unshift(current);

      const parentPath: string = current.dataset.treeParentPath || '';

      current = parentPath ? nodeMap.get(parentPath) : undefined;
    }

    return chain.map((node, index) => createStickyTreeItem(node, index));
  };

  const updateStickyTreeNavigation = () => {
    const wrap = listScrollbarRef.current?.wrapRef;

    if (!wrap) {
      if (topStickyTreeItemsRef.current.length > 0) {
        topStickyTreeItemsRef.current = [];
        setTopStickyTreeItems([]);
      }

      if (bottomStickyTreeItemsRef.current.length > 0) {
        bottomStickyTreeItemsRef.current = [];
        setBottomStickyTreeItems([]);
      }

      return;
    }

    const nodes = Array.from(wrap.querySelectorAll<HTMLElement>('[data-tree-path]')).filter((node) => Boolean(node.dataset.treePath));
    const nodeMap = new Map<string, HTMLElement>();

    nodes.forEach((node) => {
      const treePath = node.dataset.treePath || '';

      if (treePath) {
        nodeMap.set(treePath, node);
      }
    });

    const wrapRect = wrap.getBoundingClientRect();
    const firstVisibleNode = nodes.find((node) => node.getBoundingClientRect().bottom > wrapRect.top + 1);
    let topAnchorNode: HTMLElement | null = null;

    if (firstVisibleNode) {
      const firstVisibleRect = firstVisibleNode.getBoundingClientRect();

      if (firstVisibleNode.dataset.treeFolder === 'true' && firstVisibleRect.top < wrapRect.top + 1) {
        topAnchorNode = firstVisibleNode;
      } else {
        topAnchorNode = nodeMap.get(firstVisibleNode.dataset.treeParentPath || '') || null;
      }
    }

    const nextTopStickyItems = buildStickyTreeChain(topAnchorNode, nodeMap).filter((item) => {
      const node = nodeMap.get(item.path);

      return Boolean(node && node.getBoundingClientRect().top < wrapRect.top + 1);
    });

    const changedNodes = nodes.filter((node) => {
      if (node.dataset.treeActiveProject !== 'true') return false;
      if (!isChangedTreeStatus(node.dataset.treeStatus)) return false;

      if (node.dataset.treeFolder !== 'true') {
        return true;
      }

      const treePath = node.dataset.treePath || '';

      return Boolean(treePath && !expandedPaths.has(treePath));
    });
    const nextChangedNode =
      changedNodes
        .filter((node) => node.getBoundingClientRect().top >= wrapRect.bottom - 1)
        .sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top)[0] || null;
    const nextBottomStickyItems = buildStickyTreeChain(nextChangedNode, nodeMap);

    if (!isSameStickyTreeItems(topStickyTreeItemsRef.current, nextTopStickyItems)) {
      topStickyTreeItemsRef.current = nextTopStickyItems;
      setTopStickyTreeItems(nextTopStickyItems);
    }

    if (!isSameStickyTreeItems(bottomStickyTreeItemsRef.current, nextBottomStickyItems)) {
      bottomStickyTreeItemsRef.current = nextBottomStickyItems;
      setBottomStickyTreeItems(nextBottomStickyItems);
    }
  };

  const scheduleStickyTreeNavigationUpdate = () => {
    if (stickyTreeFrameRef.current !== null) {
      window.cancelAnimationFrame(stickyTreeFrameRef.current);
    }

    stickyTreeFrameRef.current = window.requestAnimationFrame(() => {
      stickyTreeFrameRef.current = null;
      updateStickyTreeNavigation();
    });
  };

  const scrollToStickyTreeItem = (targetPath: string, placement: 'top' | 'bottom') => {
    const wrap = listScrollbarRef.current?.wrapRef;
    const element = findTreeNodeElement(targetPath);

    if (!wrap || !element) return;

    const nodes = Array.from(wrap.querySelectorAll<HTMLElement>('[data-tree-path]'));
    const nodeMap = new Map<string, HTMLElement>();

    nodes.forEach((node) => {
      const treePath = node.dataset.treePath || '';

      if (treePath) {
        nodeMap.set(treePath, node);
      }
    });

    const wrapRect = wrap.getBoundingClientRect();
    const elementRect = element.getBoundingClientRect();
    const ancestorCount = buildStickyTreeChain(element, nodeMap).filter((item) => item.path !== targetPath).length;
    const topStickyOffset = ancestorCount * 22 + 1;
    const nextScrollTop =
      placement === 'bottom'
        ? Math.max(0, wrap.scrollTop + elementRect.top - wrapRect.top - (wrap.clientHeight - elementRect.height) / 2)
        : Math.max(0, wrap.scrollTop + elementRect.top - wrapRect.top - topStickyOffset);

    listScrollbarRef.current?.setScrollTop(nextScrollTop);
    scheduleStickyTreeNavigationUpdate();
  };

  useEffect(() => {
    const frameId = window.requestAnimationFrame(() => {
      updateStickyTreeNavigation();
    });
    const wrap = listScrollbarRef.current?.wrapRef;

    if (!wrap) {
      return () => {
        window.cancelAnimationFrame(frameId);
      };
    }

    const handleStickyScroll = () => {
      scheduleStickyTreeNavigationUpdate();
    };
    const resizeObserver = new ResizeObserver(() => {
      scheduleStickyTreeNavigationUpdate();
    });
    const mutationObserver = new MutationObserver(() => {
      scheduleStickyTreeNavigationUpdate();
    });

    wrap.addEventListener('scroll', handleStickyScroll, { passive: true });
    resizeObserver.observe(wrap);
    mutationObserver.observe(wrap, {
      childList: true,
      subtree: true,
    });

    return () => {
      window.cancelAnimationFrame(frameId);
      wrap.removeEventListener('scroll', handleStickyScroll);
      resizeObserver.disconnect();
      mutationObserver.disconnect();
    };
    // 树节点内容、展开状态或视图尺寸变化后重新计算粘性定位。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirChildren, expandedPaths, projects, searchQuery, isSearchMode]);

  useEffect(() => {
    return () => {
      if (stickyTreeFrameRef.current !== null) {
        window.cancelAnimationFrame(stickyTreeFrameRef.current);
        stickyTreeFrameRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (isSearchMode && !isFocusMode) {
      return;
    }

    if (!autoScrollTarget.current) return;

    scrollTreeNodeIntoView(autoScrollTarget.current);
    // 这里只响应树展开、搜索/专注视图切换和目录数据变化，scrollTreeNodeIntoView 本身依赖内部 ref。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expandedPaths, isSearchMode, isFocusMode, dirChildren]);

  useEffect(() => {
    activeSearchRequestIdRef.current = 0;
    pendingSilentResultsRef.current = {
      results: [],
      fileNameResults: [],
    };

    vscode.postMessage({
      type: 'cancelSearch',
    });

    if (!isSearchMode || !searchTargetProject) {
      hasFocusSearchQueryRef.current = false;
      const resetLoadingTimeoutId = window.setTimeout(() => {
        setIsSearchingFolder(false);
      }, 0);

      return () => {
        window.clearTimeout(resetLoadingTimeoutId);
      };
    }

    if (!folderSearchQuery.trim()) {
      silentSearchRefreshRef.current = false;
      pendingSearchResponseModeRef.current = 'normal';
      lastSubmittedSearchKeyRef.current = '';
      activeSearchRequestIdRef.current = 0;
      const resetSearchTimeoutId = window.setTimeout(() => {
        setFolderSearchResults([]);
        setFolderSearchTotalMatches(0);
        setFileNameSearchResults([]);
        setFolderSearchError('');
        setIsSearchingFolder(false);
      }, 0);

      if (!isFocusMode || !hasFocusSearchQueryRef.current) {
        return () => {
          window.clearTimeout(resetSearchTimeoutId);
        };
      }

      const revealTimeoutId = window.setTimeout(() => {
        if (!isFocusModeRef.current || folderSearchQueryRef.current.trim()) {
          return;
        }

        const activeFilePath = activeFilePathRef.current;

        if (!activeFilePath) {
          return;
        }

        hasFocusSearchQueryRef.current = false;
        selectedPathRef.current = activeFilePath;
        autoScrollTarget.current = activeFilePath;
        setSelectedPath(activeFilePath);

        vscode.postMessage({
          type: 'revealCurrentActive',
          targetPath: activeFilePath,
        });
      }, 300);

      return () => {
        window.clearTimeout(resetSearchTimeoutId);
        window.clearTimeout(revealTimeoutId);
      };
    }

    hasFocusSearchQueryRef.current = isFocusMode;

    const searchKey = [searchTargetProject.path, folderSearchType, folderSearchQuery.trim(), searchTargetProject.isRemote ? 'remote' : 'local'].join('\n');
    const isSilentRefresh = silentSearchRefreshRef.current && lastSubmittedSearchKeyRef.current === searchKey;

    silentSearchRefreshRef.current = false;

    const timeoutId = setTimeout(
      () => {
        if (!isSilentRefresh) {
          setFolderSearchResults([]);
          setFolderSearchTotalMatches(0);
          setFileNameSearchResults([]);
          setFolderSearchError('');
          setCurrentActiveMatch(0);
          setIsSearchingFolder(true);
        }

        pendingSearchResponseModeRef.current = isSilentRefresh ? 'silent' : 'normal';
        lastSubmittedSearchKeyRef.current = searchKey;

        const requestId = latestSearchRequestIdRef.current + 1;
        latestSearchRequestIdRef.current = requestId;
        activeSearchRequestIdRef.current = requestId;

        if (folderSearchType === 'content') {
          vscode.postMessage({
            type: 'searchInFolder',
            requestId,
            fsPath: searchTargetProject.path,
            query: folderSearchQuery,
            isRemote: searchTargetProject.isRemote,
            focusOnly: false,
          });
        } else {
          vscode.postMessage({
            type: 'searchFileName',
            requestId,
            fsPath: searchTargetProject.path,
            query: folderSearchQuery,
            isRemote: searchTargetProject.isRemote,
            focusOnly: false,
          });
        }
      },
      isSilentRefresh ? 80 : 250,
    );

    return () => {
      clearTimeout(timeoutId);
      activeSearchRequestIdRef.current = 0;
      vscode.postMessage({
        type: 'cancelSearch',
      });
    };
  }, [folderSearchQuery, isSearchMode, searchTargetProject, folderSearchType, isFocusMode, searchRefreshVersion]);

  const handleSearch = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setSearchQuery(val);

    const prevState = vscode.getState() as Record<string, unknown> | undefined;

    vscode.setState({
      ...(prevState || {}),
      searchQuery: val,
    });
  };

  const currentBaseUri = normalizePatchPath(currentUri.split('?')[0] || currentWorkspace?.fsPath || '');
  const isCurrentProjectPath = (projectPath: string) => {
    return normalizePatchPath(projectPath.split('?')[0]) === currentBaseUri;
  };
  const projectInHistory = projects.find((p) => isCurrentProjectPath(p.fsPath));
  const inHistory = !!projectInHistory;

  const activeProjectToRender = useMemo(() => {
    if (projectInHistory) {
      return projectInHistory;
    }

    if (!currentWorkspace) {
      return null;
    }

    return currentWorkspace;
  }, [currentWorkspace, projectInHistory]);

  const otherProjects = projects.filter((p) => !isCurrentProjectPath(p.fsPath));

  const matchSearch = (p: Project) => {
    if (!searchQuery) return true;

    const title = p.customName || p.name;
    const displayPath = getDisplayPath(p);
    const full = `${title} ${p.name} ${displayPath} ${p.fsPath}`.toLowerCase();

    return full.includes(String(searchQuery).toLowerCase().trim());
  };

  const filteredOtherProjects = otherProjects.filter(matchSearch);
  const isCurrentVisible = activeProjectToRender && matchSearch(activeProjectToRender);

  const revealVisibleProjectPaths = useMemo(() => {
    const paths: string[] = [];

    if (isSearchMode && searchTargetProject && searchTargetProject.path) {
      paths.push(searchTargetProject.path);
    } else {
      paths.push(...filteredOtherProjects.map((p) => p.fsPath));

      if (isCurrentVisible && activeProjectToRender) {
        paths.unshift(activeProjectToRender.fsPath);
      }
    }

    return paths;
  }, [isSearchMode, searchTargetProject, filteredOtherProjects, isCurrentVisible, activeProjectToRender]);

  const revealVisibleProjectPathKey = revealVisibleProjectPaths.join('\n');

  useEffect(() => {
    vscode.postMessage({
      type: 'updateRevealVisibility',
      visibleProjectPaths: revealVisibleProjectPaths,
    });
  }, [revealVisibleProjectPathKey, revealVisibleProjectPaths]);

  const watchedTreePathKey = useMemo(() => {
    return Array.from(expandedPaths).sort().join('\n');
  }, [expandedPaths]);

  useEffect(() => {
    vscode.postMessage({
      type: 'updateWatchedTreePaths',
      paths: Array.from(expandedPaths),
      focusMode: isFocusMode,
      focusRootPath,
    });
  }, [watchedTreePathKey, expandedPaths, isFocusMode, focusRootPath]);

  const normalizeTreePath = (pathValue: string) => {
    if (!pathValue) return '';

    return decodeURIComponent(pathValue.split('?')[0]).replace(/\\/g, '/').replace(/\/+$/, '');
  };

  const getParentTreePath = (pathValue: string) => {
    const normalizedPath = normalizeTreePath(pathValue);

    if (!normalizedPath) return '';

    const index = normalizedPath.lastIndexOf('/');

    if (index <= 0) return '';

    return normalizedPath.slice(0, index);
  };

  /**
   * @description 当前名称搜索中真正匹配的文件夹
   *
   * 匹配文件夹作为独立搜索结果展示；用户展开它以后，内部恢复为普通目录树，
   * 不再继续用搜索词过滤，因此可以正常查看这个文件夹中的全部内容。
   */
  const matchedFileNameSearchFolderPaths = useMemo(() => {
    if (folderSearchType !== 'name' || !folderSearchQuery.trim()) {
      return [] as string[];
    }

    return fileNameSearchResults
      .filter((item) => item.isFolder)
      .map((item) => normalizeTreePath(item.path))
      .filter(Boolean);
  }, [fileNameSearchResults, folderSearchQuery, folderSearchType]);

  const isSelectedDirectParentPath = (parentPath: string) => {
    if (!selectedPath || !parentPath) return false;

    const normalizedParentPath = normalizeTreePath(parentPath);
    const selectedParentPath = getParentTreePath(selectedPath);

    return normalizedParentPath === selectedParentPath;
  };

  const getTreeChildrenClassName = (parentPath: string, extraClassName: string = '') => {
    return [styles['tree-children'], isSelectedDirectParentPath(parentPath) ? styles['active-tree-guide'] : '', extraClassName].filter(Boolean).join(' ');
  };

  function requestReadDir(pathValue: string, projectName: string, forceRefresh: boolean = false) {
    const activeFocusRootPath = focusRootPathRef.current;
    const focusOnly = isFocusModeRef.current && !!activeFocusRootPath && isPathInside(pathValue, activeFocusRootPath);

    vscode.postMessage({
      type: focusOnly ? 'readFocusDir' : 'readDir',
      fsPath: pathValue,
      projectName,
      focusOnly,
      forceRefresh,
    });
  }

  const applyRecursiveExpandedPaths = (paths: Set<string>) => {
    if (paths.size === 0) return;

    const next = new Set(expandedPathsRef.current);
    paths.forEach((pathValue) => next.add(pathValue));
    expandedPathsRef.current = next;
    setExpandedPaths(next);
  };

  const collectRecursiveFolderExpand = (
    state: {
      projectName: string;
      pendingPaths: Set<string>;
      processedPaths: Set<string>;
    },
    folderPath: string,
    pathsToExpand: Set<string>,
    loadedChildren?: DirChild[],
  ) => {
    if (state.processedPaths.has(folderPath)) return;

    pathsToExpand.add(folderPath);

    const children = loadedChildren || dirChildrenRef.current[folderPath];

    if (!children) {
      if (!state.pendingPaths.has(folderPath)) {
        state.pendingPaths.add(folderPath);
        setLoadingPaths((prev) => new Set(prev).add(folderPath));
        requestReadDir(folderPath, state.projectName);
      }

      return;
    }

    state.pendingPaths.delete(folderPath);
    state.processedPaths.add(folderPath);

    children.forEach((child) => {
      if (!child.isFolder) return;

      collectRecursiveFolderExpand(state, child.path, pathsToExpand);
    });
  };

  const startRecursiveFolderExpand = (folderPath: string, projectName: string) => {
    const state = {
      projectName,
      pendingPaths: new Set<string>(),
      processedPaths: new Set<string>(),
    };
    const pathsToExpand = new Set<string>();

    recursiveFolderExpandStatesRef.current.set(folderPath, state);
    collectRecursiveFolderExpand(state, folderPath, pathsToExpand);
    applyRecursiveExpandedPaths(pathsToExpand);

    if (state.pendingPaths.size === 0) {
      recursiveFolderExpandStatesRef.current.delete(folderPath);
    }
  };

  function continueRecursiveFolderExpand(folderPath: string, children: DirChild[]) {
    recursiveFolderExpandStatesRef.current.forEach((state, rootPath) => {
      if (!state.pendingPaths.has(folderPath)) return;

      const pathsToExpand = new Set<string>();

      collectRecursiveFolderExpand(state, folderPath, pathsToExpand, children);
      applyRecursiveExpandedPaths(pathsToExpand);

      if (state.pendingPaths.size === 0) {
        recursiveFolderExpandStatesRef.current.delete(rootPath);
      }
    });
  }

  const cancelRecursiveFolderExpand = (folderPath: string) => {
    recursiveFolderExpandStatesRef.current.forEach((_, rootPath) => {
      if (isPathInside(rootPath, folderPath) || isPathInside(folderPath, rootPath)) {
        recursiveFolderExpandStatesRef.current.delete(rootPath);
      }
    });
  };

  function isSameTreePath(leftPath: string, rightPath: string) {
    return normalizePatchPath(leftPath) === normalizePatchPath(rightPath);
  }

  const getCurrentWorkspacePath = () => {
    return currentWorkspace?.fsPath || currentUri || '';
  };

  const isRemoteTreePath = (pathValue: string) => {
    return pathValue.startsWith('vscode-vfs://') || /^https?:\/\//i.test(pathValue);
  };

  const isInsideCurrentWorkspacePath = (pathValue: string) => {
    const workspacePath = getCurrentWorkspacePath();

    if (!workspacePath || isRemoteTreePath(pathValue) || isRemoteTreePath(workspacePath)) {
      return false;
    }

    return isPathInside(normalizePatchPath(pathValue), normalizePatchPath(workspacePath));
  };

  const getFallbackParentUriString = (pathValue: string) => {
    const normalized = pathValue.replace(/\\/g, '/').replace(/\/[^/]*$/, '');
    return normalized || pathValue;
  };

  const getParentUriString = (pathValue: string) => {
    if (!pathValue) return '';

    try {
      if (pathValue.includes('://')) {
        const url = new URL(pathValue);
        const pathname = url.pathname.replace(/\/[^/]*$/, '') || '/';
        url.pathname = pathname;
        url.search = '';
        url.hash = '';
        return url.toString().replace(/\/$/, '');
      }
    } catch {
      return getFallbackParentUriString(pathValue);
    }

    return getFallbackParentUriString(pathValue);
  };

  const getCreateParentPath = (payload: ContextMenuPayload) => {
    if (payload.isFolder === false) {
      return getParentUriString(payload.path);
    }

    return payload.path;
  };

  const canCreateInPayload = (payload: ContextMenuPayload) => {
    const targetPath = getCreateParentPath(payload);

    return !!payload.isActiveProject && isInsideCurrentWorkspacePath(targetPath);
  };

  const beginCreateEntity = (type: 'file' | 'folder', payload: ContextMenuPayload) => {
    const parentPath = getCreateParentPath(payload);

    if (!canCreateInPayload(payload)) {
      return;
    }

    const projectName = payload.projectName || getProjectNameByPath(parentPath) || '当前项目';
    const nextCreateEntity: PendingCreateEntity = {
      parentPath,
      type,
      projectName,
      isActiveProject: true,
    };

    clearDragExpandTimer();
    setDraggingEntity(null);
    setDragOverPath('');
    setInvalidDragOverPath('');
    pendingCreateEntityRef.current = nextCreateEntity;
    pendingCreateNameRef.current = '';
    setPendingCreateEntity(nextCreateEntity);
    setPendingCreateName('');
    setSelectedPath(parentPath);
    setExpandedPaths((prev) => new Set(prev).add(parentPath));
    setDirChildren((prev) => {
      if (prev[parentPath]) return prev;

      return {
        ...prev,
        [parentPath]: [],
      };
    });
  };

  const getLoadedTreeItemByPath = (pathValue: string) => {
    const normalizedPath = normalizePatchPath(pathValue);

    if (!normalizedPath) return null;

    for (const children of Object.values(dirChildrenRef.current)) {
      const matched = children.find((child) => normalizePatchPath(child.path) === normalizedPath);

      if (matched) {
        return matched;
      }
    }

    return null;
  };

  function beginCreateEntityFromFocusSelection(type: 'file' | 'folder') {
    const rootPath = focusRootPath || getCurrentWorkspacePath();

    if (!rootPath) return;

    const currentSelectedPath = selectedPathRef.current;
    const selectedTreeItem = currentSelectedPath && isPathInside(currentSelectedPath, rootPath) ? getLoadedTreeItemByPath(currentSelectedPath) : null;
    const hasExplicitTreeSelection = !!selectedTreeItem;
    const selectedTargetPath = hasExplicitTreeSelection ? currentSelectedPath : rootPath;
    const selectedIsFolder = isSameTreePath(selectedTargetPath, rootPath) || !!selectedTreeItem?.isFolder;
    const parentPath = selectedIsFolder ? selectedTargetPath : getParentUriString(selectedTargetPath);
    const projectName = focusRootName || getProjectNameByPath(parentPath) || '当前项目';

    beginCreateEntity(type, {
      path: parentPath,
      name: projectName,
      isFolder: true,
      projectName,
      isActiveProject: true,
      isRemote: isRemoteTreePath(parentPath),
    });
  }

  const cancelPendingCreateEntity = () => {
    pendingCreateBlurConfirmingRef.current = false;
    pendingCreateEntityRef.current = null;
    pendingCreateNameRef.current = '';
    setPendingCreateEntity(null);
    setPendingCreateName('');
  };

  const commitPendingCreateEntity = (entity: PendingCreateEntity | null = pendingCreateEntityRef.current, rawName: string = pendingCreateNameRef.current) => {
    if (!entity) return;

    const name = rawName.trim();

    if (!name) {
      cancelPendingCreateEntity();
      return;
    }

    vscode.postMessage({
      type: entity.type === 'file' ? 'createFile' : 'createFolder',
      fsPath: entity.parentPath,
      name,
    });

    pendingCreateBlurConfirmingRef.current = false;
    pendingCreateEntityRef.current = null;
    pendingCreateNameRef.current = '';
    setPendingCreateEntity(null);
    setPendingCreateName('');
  };

  const focusPendingCreateInput = () => {
    window.setTimeout(() => {
      pendingCreateInputRef.current?.focus();
    }, 0);
  };

  const requestPendingCreateBlurConfirm = () => {
    const entity = pendingCreateEntityRef.current;
    const name = pendingCreateNameRef.current.trim();

    if (!entity) return;

    if (!name) {
      cancelPendingCreateEntity();
      return;
    }

    if (pendingCreateBlurConfirmingRef.current) return;

    pendingCreateBlurConfirmingRef.current = true;

    vscode.postMessage({
      type: 'confirmCreateEntityOnBlur',
      entityType: entity.type,
      name,
    });
  };

  function handlePendingCreateBlurConfirmResult(action: string) {
    if (!pendingCreateEntityRef.current) return;

    pendingCreateBlurConfirmingRef.current = false;

    if (action === 'confirm') {
      commitPendingCreateEntity();
      return;
    }

    if (action === 'continue') {
      focusPendingCreateInput();
      return;
    }

    cancelPendingCreateEntity();
  }

  const canRenameEntity = (payload: ContextMenuPayload) => {
    const workspacePath = getCurrentWorkspacePath();

    return (
      !!payload.isActiveProject &&
      !!workspacePath &&
      !!payload.path &&
      !payload.isRemote &&
      !isRemoteTreePath(payload.path) &&
      isInsideCurrentWorkspacePath(payload.path) &&
      !isSameTreePath(payload.path, workspacePath)
    );
  };

  const beginRenameEntity = (payload: ContextMenuPayload) => {
    if (!canRenameEntity(payload)) {
      return;
    }

    clearDragExpandTimer();
    setDraggingEntity(null);
    setDragOverPath('');
    setInvalidDragOverPath('');
    setPendingCreateEntity(null);
    setPendingCreateName('');

    const nextRenameEntity: PendingRenameEntity = {
      path: payload.path,
      name: payload.name || '',
      isFolder: !!payload.isFolder,
      projectName: payload.projectName || getProjectNameByPath(payload.path) || '当前项目',
      isActiveProject: true,
    };

    pendingRenameEntityRef.current = nextRenameEntity;
    pendingRenameNameRef.current = payload.name || '';
    setPendingRenameEntity(nextRenameEntity);
    setPendingRenameName(payload.name || '');
    setSelectedPath(payload.path);
  };

  const cancelPendingRenameEntity = () => {
    pendingRenameBlurConfirmingRef.current = false;
    pendingRenameEntityRef.current = null;
    pendingRenameNameRef.current = '';
    setPendingRenameEntity(null);
    setPendingRenameName('');
  };

  const commitPendingRenameEntity = (entity: PendingRenameEntity | null = pendingRenameEntityRef.current, rawName: string = pendingRenameNameRef.current) => {
    if (!entity) return;

    const name = rawName.trim();

    if (!name || name === entity.name) {
      cancelPendingRenameEntity();
      return;
    }

    vscode.postMessage({
      type: 'renameFileEntity',
      fsPath: entity.path,
      newName: name,
      isFolder: entity.isFolder,
    });

    pendingRenameBlurConfirmingRef.current = false;
    pendingRenameEntityRef.current = null;
    pendingRenameNameRef.current = '';
    setPendingRenameEntity(null);
    setPendingRenameName('');
  };

  const focusPendingRenameInput = () => {
    window.setTimeout(() => {
      pendingRenameInputRef.current?.focus();
    }, 0);
  };

  const requestPendingRenameBlurConfirm = () => {
    const entity = pendingRenameEntityRef.current;
    const name = pendingRenameNameRef.current.trim();

    if (!entity) return;

    if (!name || name === entity.name) {
      cancelPendingRenameEntity();
      return;
    }

    if (pendingRenameBlurConfirmingRef.current) return;

    pendingRenameBlurConfirmingRef.current = true;

    vscode.postMessage({
      type: 'confirmRenameEntityOnBlur',
      oldName: entity.name,
      newName: name,
      isFolder: entity.isFolder,
    });
  };

  function handlePendingRenameBlurConfirmResult(action: string) {
    if (!pendingRenameEntityRef.current) return;

    pendingRenameBlurConfirmingRef.current = false;

    if (action === 'confirm') {
      commitPendingRenameEntity();
      return;
    }

    if (action === 'continue') {
      focusPendingRenameInput();
      return;
    }

    cancelPendingRenameEntity();
  }

  const canDragEntity = (pathValue: string, isActiveProject: boolean) => {
    if (pendingCreateEntity || pendingRenameEntity) {
      return false;
    }

    const workspacePath = getCurrentWorkspacePath();

    return !!isActiveProject && !!workspacePath && !isRemoteTreePath(pathValue) && isInsideCurrentWorkspacePath(pathValue) && !isSameTreePath(pathValue, workspacePath);
  };

  const resolveTreeDraggingEntity = (entity: DraggingEntity): TreeDraggingEntity => {
    const selected = selectedItemsRef.current;

    if (selected.size <= 1 || !selected.has(entity.path)) {
      return {
        ...entity,
        entities: [entity],
      };
    }

    const selectedEntities = getFocusModeFlatItems()
      .filter((item) => selected.has(item.path))
      .map((item) => ({
        path: item.path,
        name: item.name,
        isFolder: item.isFolder,
        projectName: entity.projectName,
      }));

    const topLevelEntities = selectedEntities.filter((item) => {
      return !selectedEntities.some((parentItem) => {
        return parentItem.isFolder && !isSameTreePath(parentItem.path, item.path) && isPathInside(item.path, parentItem.path);
      });
    });

    return {
      ...entity,
      entities: topLevelEntities.length > 0 ? topLevelEntities : [entity],
    };
  };

  const canDropEntityToFolder = (entity: DraggingEntity | null, targetFolderPath: string, isActiveProject: boolean) => {
    if (!entity || !targetFolderPath || !isActiveProject) return false;
    if (!canDragEntity(entity.path, true)) return false;
    if (!isInsideCurrentWorkspacePath(targetFolderPath)) return false;
    if (isSameTreePath(entity.path, targetFolderPath)) return false;

    const sourceParentPath = getParentUriString(entity.path);

    if (isSameTreePath(sourceParentPath, targetFolderPath)) {
      return false;
    }

    if (entity.isFolder && isPathInside(normalizePatchPath(targetFolderPath), normalizePatchPath(entity.path))) {
      return false;
    }

    return true;
  };

  const getMovableDraggingEntities = (entity: TreeDraggingEntity, targetFolderPath: string, isActiveProject: boolean) => {
    const resolvedEntity = resolveTreeDraggingEntity(entity);

    return resolvedEntity.entities.filter((item) => canDropEntityToFolder(item, targetFolderPath, isActiveProject));
  };

  const canDropDraggingEntityToFolder = (entity: TreeDraggingEntity, targetFolderPath: string, isActiveProject: boolean) => {
    const targetInsideDraggingFolder = entity.entities.some((item) => {
      return item.isFolder && isPathInside(normalizePatchPath(targetFolderPath), normalizePatchPath(item.path));
    });

    if (targetInsideDraggingFolder) return false;

    return getMovableDraggingEntities(entity, targetFolderPath, isActiveProject).length > 0;
  };

  const handleDragStart = (entity: TreeDraggingEntity) => {
    clearDragExpandTimer();
    setDraggingEntity(entity);

    if (entity.entities.length === 1 && !selectedItemsRef.current.has(entity.path)) {
      clearSelection();
    }

    selectedPathRef.current = entity.path;
    setSelectedPath(entity.path);
  };

  const handleDragEnd = () => {
    clearDragExpandTimer();
    setDraggingEntity(null);
    setDragOverPath('');
    setInvalidDragOverPath('');
  };

  const handleDragOverFolder = (entity: TreeDraggingEntity, targetFolderPath: string, isActiveProject: boolean) => {
    const canDrop = canDropDraggingEntityToFolder(entity, targetFolderPath, isActiveProject);

    if (canDrop) {
      setDragOverPath(targetFolderPath);
      setInvalidDragOverPath('');

      if (!expandedPathsRef.current.has(targetFolderPath) && dragExpandTargetPathRef.current !== targetFolderPath) {
        clearDragExpandTimer();
        dragExpandTargetPathRef.current = targetFolderPath;
        dragExpandTimerRef.current = window.setTimeout(() => {
          const next = new Set(expandedPathsRef.current);

          next.add(targetFolderPath);
          expandedPathsRef.current = next;
          setExpandedPaths(next);

          if (!dirChildrenRef.current[targetFolderPath]) {
            setLoadingPaths((prev) => new Set(prev).add(targetFolderPath));
            requestReadDir(targetFolderPath, getProjectNameByPath(targetFolderPath));
          }

          dragExpandTimerRef.current = null;
          dragExpandTargetPathRef.current = '';
        }, 600);
      }
    } else {
      clearDragExpandTimer();
      setDragOverPath('');
      setInvalidDragOverPath(targetFolderPath);
    }
  };

  const handleDragLeaveFolder = (targetFolderPath: string) => {
    if (dragExpandTargetPathRef.current === targetFolderPath) {
      clearDragExpandTimer();
    }

    setDragOverPath((prev) => (prev === targetFolderPath ? '' : prev));
    setInvalidDragOverPath((prev) => (prev === targetFolderPath ? '' : prev));
  };

  const handleExternalDragOverFolder = (targetFolderPath: string, isActiveProject: boolean) => {
    const canDrop = isActiveProject && !pendingCreateEntity && !pendingRenameEntity && !isRemoteTreePath(targetFolderPath);

    if (!canDrop) {
      setDragOverPath('');
      setInvalidDragOverPath(targetFolderPath);
      return;
    }

    setDragOverPath(targetFolderPath);
    setInvalidDragOverPath('');

    if (!expandedPathsRef.current.has(targetFolderPath) && dragExpandTargetPathRef.current !== targetFolderPath) {
      clearDragExpandTimer();
      dragExpandTargetPathRef.current = targetFolderPath;
      dragExpandTimerRef.current = window.setTimeout(() => {
        const next = new Set(expandedPathsRef.current);

        next.add(targetFolderPath);
        expandedPathsRef.current = next;
        setExpandedPaths(next);

        if (!dirChildrenRef.current[targetFolderPath]) {
          setLoadingPaths((prev) => new Set(prev).add(targetFolderPath));
          requestReadDir(targetFolderPath, getProjectNameByPath(targetFolderPath));
        }

        dragExpandTimerRef.current = null;
        dragExpandTargetPathRef.current = '';
      }, 600);
    }
  };

  const handleExternalFileDrop = async (files: File[], targetFolderPath: string, isActiveProject: boolean, sourcePaths: string[] = []) => {
    clearDragExpandTimer();
    setDragOverPath('');
    setInvalidDragOverPath('');

    if (
      (files.length === 0 && sourcePaths.length === 0) ||
      !isActiveProject ||
      pendingCreateEntity ||
      pendingRenameEntity ||
      isRemoteTreePath(targetFolderPath)
    ) {
      return;
    }

    const acceptedNames = new Set<string>();
    const skippedNames: string[] = [];
    const sourcePathMap = new Map<string, string[]>();

    sourcePaths.forEach((sourcePath) => {
      const name = getExternalSourceFileName(sourcePath);

      if (!name) return;

      const paths = sourcePathMap.get(name) || [];

      paths.push(sourcePath);
      sourcePathMap.set(name, paths);
    });

    const acceptedFiles = files.filter((file) => {
      if (acceptedNames.has(file.name)) {
        skippedNames.push(file.name);
        return false;
      }

      acceptedNames.add(file.name);
      return true;
    });
    const serializedFiles = await Promise.all(
      acceptedFiles.map(async (file) => {
        try {
          const fileSourcePath = String((file as ExternalSystemFile).path || '');
          const matchedSourcePath = sourcePathMap.get(file.name)?.shift() || '';
          const sourcePath = isAbsoluteLocalPath(fileSourcePath) ? fileSourcePath : matchedSourcePath;

          return {
            file: {
              name: file.name,
              size: file.size,
              sourcePath: sourcePath || undefined,
              base64: sourcePath ? undefined : await readFileAsBase64(file),
            },
            failedName: '',
          };
        } catch {
          return {
            file: null,
            failedName: file.name,
          };
        }
      }),
    );
    const remainingSourceFiles = Array.from(sourcePathMap.entries()).flatMap(([name, paths]) => {
      return paths.flatMap((sourcePath) => {
        if (acceptedNames.has(name)) {
          return [];
        }

        acceptedNames.add(name);

        return [
          {
            name,
            sourcePath,
          },
        ];
      });
    });
    const importedFiles = [...serializedFiles.flatMap((item) => (item.file ? [item.file] : [])), ...remainingSourceFiles];
    const failedNames = serializedFiles.map((item) => item.failedName).filter(Boolean);

    const nextExpandedPaths = new Set(expandedPathsRef.current);

    nextExpandedPaths.add(targetFolderPath);
    expandedPathsRef.current = nextExpandedPaths;
    setExpandedPaths(nextExpandedPaths);
    setLoadingPaths((prev) => new Set(prev).add(targetFolderPath));
    selectedPathRef.current = targetFolderPath;
    setSelectedPath(targetFolderPath);

    vscode.postMessage({
      type: 'importExternalFiles',
      targetFolderFsPath: targetFolderPath,
      files: importedFiles,
      skippedNames,
      failedNames,
    });
  };

  const handleDropOnFolder = (entity: TreeDraggingEntity, targetFolderPath: string, isActiveProject: boolean) => {
    if (pendingCreateEntity || pendingRenameEntity) {
      handleDragEnd();
      return;
    }

    clearDragExpandTimer();
    setDragOverPath('');
    setInvalidDragOverPath('');

    if (!canDropDraggingEntityToFolder(entity, targetFolderPath, isActiveProject)) {
      return;
    }

    const movableEntities = getMovableDraggingEntities(entity, targetFolderPath, isActiveProject);

    const nextExpandedPaths = new Set(expandedPathsRef.current);

    nextExpandedPaths.add(targetFolderPath);
    expandedPathsRef.current = nextExpandedPaths;
    setExpandedPaths(nextExpandedPaths);

    if (!dirChildrenRef.current[targetFolderPath]) {
      setLoadingPaths((prev) => new Set(prev).add(targetFolderPath));
      requestReadDir(targetFolderPath, getProjectNameByPath(targetFolderPath));
    }

    vscode.postMessage({
      type: 'moveFileEntities',
      targetFolderFsPath: targetFolderPath,
      items: movableEntities.map((item) => ({
        path: item.path,
        isFolder: item.isFolder,
      })),
    });

    clearSelection();
    selectedPathRef.current = targetFolderPath;
    setSelectedPath(targetFolderPath);
  };

  const getDropClassName = (targetFolderPath: string) => {
    if (pendingCreateEntity || pendingRenameEntity) {
      return '';
    }

    if (dragOverPath === targetFolderPath) {
      return styles['drop-target'];
    }

    if (invalidDragOverPath === targetFolderPath) {
      return styles['drop-target-invalid'];
    }

    return '';
  };

  const getDropTreeClassName = (targetFolderPath: string) => {
    if (pendingCreateEntity || pendingRenameEntity) {
      return '';
    }

    return dragOverPath === targetFolderPath ? styles['drop-target-tree'] : '';
  };

  const renderDragAwareTooltip = (content: React.ReactNode, children: React.ReactElement) => {
    if (draggingEntity) {
      return children;
    }

    return (
      <Tooltip content={content} placement="bottom" align="start" delay={2000}>
        {children}
      </Tooltip>
    );
  };

  const renderRenameInput = (entityPath: string) => {
    if (!pendingRenameEntity || !isSameTreePath(pendingRenameEntity.path, entityPath)) {
      return null;
    }

    return (
      <input
        ref={pendingRenameInputRef}
        className={`${styles['sub-name']} ${styles['rename-entity-input']}`}
        value={pendingRenameName}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => {
          pendingRenameNameRef.current = e.target.value;
          setPendingRenameName(e.target.value);
        }}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onBlur={requestPendingRenameBlurConfirm}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commitPendingRenameEntity();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            cancelPendingRenameEntity();
          }
        }}
      />
    );
  };

  const renderPendingCreateRow = (parentPath: string, _projectName: string, isActiveProject: boolean) => {
    if (!pendingCreateEntity || !isSameTreePath(pendingCreateEntity.parentPath, parentPath)) {
      return null;
    }

    if (!pendingCreateEntity.isActiveProject || !isActiveProject) {
      return null;
    }

    const isFolder = pendingCreateEntity.type === 'folder';

    return (
      <div className={styles['new-entity-wrapper']} key={`pending-${parentPath}`}>
        <div className={`${styles['sub-item']} ${styles['new-entity-row']} ${styles['selected']}`}>
          <div className={styles['chevron-placeholder']}></div>

          {isFolder ? (
            <FileIcon fileName={pendingCreateName || 'untitled'} isFolder className={`${styles['sub-icon']} ${styles['folder-icon']}`} />
          ) : (
            <FileIcon fileName={pendingCreateName || 'untitled'} className={styles['sub-icon']} />
          )}

          <input
            ref={pendingCreateInputRef}
            className={styles['new-entity-input']}
            value={pendingCreateName}
            placeholder={isFolder ? '新建文件夹' : '新建文件'}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => {
              pendingCreateNameRef.current = e.target.value;
              setPendingCreateName(e.target.value);
            }}
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            onBlur={requestPendingCreateBlurConfirm}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commitPendingCreateEntity();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                cancelPendingCreateEntity();
              }
            }}
          />
        </div>
      </div>
    );
  };

  const handleOpenProject = (pathValue: string) => {
    vscode.postMessage({
      type: 'openProject',
      fsPath: pathValue,
    });
  };

  const handleOpenCurrent = (pathValue: string, e: React.MouseEvent) => {
    e.stopPropagation();

    vscode.postMessage({
      type: 'openProjectCurrent',
      fsPath: pathValue,
    });
  };

  const handleOpenFile = (pathValue: string, projectName: string, isActiveProject: boolean, e: React.MouseEvent) => {
    e.stopPropagation();

    activeFilePathRef.current = pathValue;
    selectedPathRef.current = pathValue;
    setSelectedPath(pathValue);
    setContextMenu((prev) => ({
      ...prev,
      visible: false,
    }));

    if (pathValue.toLowerCase().endsWith('.md')) {
      vscode.postMessage({
        type: 'previewWithVditor',
        fsPath: pathValue,
        projectName,
        isActiveProject,
      });
    } else if (isImageFile(pathValue)) {
      vscode.postMessage({
        type: 'openImageNative',
        fsPath: pathValue,
      });
    } else if (isExcelFile(pathValue)) {
      vscode.postMessage({
        type: 'previewWithExcel',
        fsPath: pathValue,
        projectName,
        isActiveProject,
      });
    } else if (isPdfFile(pathValue)) {
      vscode.postMessage({
        type: 'previewWithPdf',
        fsPath: pathValue,
        projectName,
        isActiveProject,
      });
    } else {
      vscode.postMessage({
        type: isActiveProject ? 'openFileNormal' : 'openFile',
        fsPath: pathValue,
        projectName,
      });
    }
  };

  const handleToggleExpand = (pathValue: string, projectName: string, _: boolean, e: React.MouseEvent) => {
    e.stopPropagation();

    setSelectedPath(pathValue);

    setContextMenu((prev) => ({
      ...prev,
      visible: false,
    }));

    const next = new Set(expandedPathsRef.current);
    const isExpanding = !next.has(pathValue);

    if (isExpanding) {
      next.add(pathValue);
    } else {
      cancelRecursiveFolderExpand(pathValue);
      next.delete(pathValue);
    }

    expandedPathsRef.current = next;
    setExpandedPaths(next);

    /**
     * 已加载过的目录直接复用前端数据；文件系统变更时会由 refreshExpandedDirs
     * 主动强制刷新，不需要每次展开都重新读取。
     */
    if (isExpanding && !dirChildrenRef.current[pathValue]) {
      setLoadingPaths((loading) => new Set(loading).add(pathValue));
      requestReadDir(pathValue, projectName);
    }
  };

  const handleContextMenu = (e: React.MouseEvent, type: 'top' | 'sub', payload: ContextMenuPayload) => {
    e.preventDefault();
    e.stopPropagation();

    setSelectedPath(payload.path);

    const selItems = selectedItemsRef.current;
    const multiSelected = selItems.size > 1 && selItems.has(payload.path) ? getFocusModeFlatItems().filter((item) => selItems.has(item.path)) : undefined;

    setContextMenu({
      visible: true,
      x: e.clientX,
      y: e.clientY,
      type,
      payload: {
        ...payload,
        canPasteFile: Boolean(copiedFilePath),
      } as ContextMenuPayload,
      selectedItems: multiSelected,
    });
  };

  const parseSelectedPathsArg = (argValue?: string) => {
    try {
      const value = JSON.parse(argValue || '[]');

      return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && !!item) : [];
    } catch {
      return [];
    }
  };

  const parseSelectedEntitiesArg = (argValue?: string) => {
    try {
      const value = JSON.parse(argValue || '[]');

      return Array.isArray(value)
        ? value
            .map((item) => ({
              path: String(item?.path || ''),
              isFolder: !!item?.isFolder,
            }))
            .filter((item) => !!item.path)
        : [];
    } catch {
      return [];
    }
  };

  const openFileInNewTab = (pathValue: string, projectName: string, isActiveProject: boolean) => {
    if (isImageFile(pathValue)) {
      vscode.postMessage({
        type: 'openImageNative',
        fsPath: pathValue,
      });
    } else if (isExcelFile(pathValue)) {
      vscode.postMessage({
        type: 'previewWithExcel',
        fsPath: pathValue,
        projectName: projectName || '未知项目',
        isActiveProject,
      });
    } else if (isPdfFile(pathValue)) {
      vscode.postMessage({
        type: 'previewWithPdf',
        fsPath: pathValue,
        projectName: projectName || '未知项目',
      });
    } else {
      vscode.postMessage({
        type: isActiveProject ? 'openFileNormalInNewTab' : 'openFileInNewTab',
        fsPath: pathValue,
        projectName,
      });
    }
  };

  const executeMenuAction = (action: string, arg?: string, payloadOverride?: ContextMenuPayload) => {
    setContextMenu((prev) => ({
      ...prev,
      visible: false,
    }));

    const payload = payloadOverride || contextMenu.payload;

    switch (action) {
      case 'addToHistory':
        vscode.postMessage({
          type: 'addToHistory',
          fsPath: payload.path,
          projectName: payload.originalName || payload.name,
        });
        break;

      case 'addToGitList':
        vscode.postMessage({
          type: 'addToGitList',
          fsPath: payload.path,
        });
        break;

      case 'openInVsCode':
        vscode.postMessage({
          type: 'openInVsCode',
          fsPath: payload.path,
        });
        break;

      case 'openInIntegratedTerminal':
        vscode.postMessage({
          type: 'openInIntegratedTerminal',
          fsPath: payload.path,
        });
        break;

      case 'openWith':
        vscode.postMessage({
          type: 'openWith',
          fsPath: payload.path,
          projectName: payload.projectName || '未知项目',
        });
        break;

      case 'openProjectCurrent':
        vscode.postMessage({
          type: 'openProjectCurrent',
          fsPath: payload.path,
        });
        break;

      case 'openInNewWindow':
        vscode.postMessage({
          type: 'openInNewWindow',
          fsPath: payload.path,
        });
        break;

      case 'edit':
        vscode.postMessage({
          type: 'editProjectName',
          fsPath: payload.path,
        });
        break;

      case 'changeAddress':
        vscode.postMessage({
          type: 'changeAddress',
          fsPath: payload.path,
        });
        break;

      case 'switchBranch':
        vscode.postMessage({
          type: 'switchBranch',
          fsPath: payload.path,
        });
        break;

      case 'copyText':
        vscode.postMessage({
          type: 'copyToClipboard',
          text: arg,
        });
        break;

      case 'copyPath':
        vscode.postMessage({
          type: 'copyEntityPath',
          fsPath: payload.path,
          pathType: arg,
        });
        break;

      case 'copyFile':
        vscode.postMessage({
          type: 'copyFile',
          fsPath: payload.path,
        });
        break;

      case 'pasteFile':
        vscode.postMessage({
          type: 'pasteFile',
          targetFolderPath: payload.path,
        });
        break;

      case 'createFile':
        beginCreateEntity('file', payload);
        break;

      case 'createFolder':
        beginCreateEntity('folder', payload);
        break;
      case 'renameFileEntity':
        beginRenameEntity(payload);
        break;

      case 'deleteFileEntity':
        vscode.postMessage({
          type: 'deleteFileEntity',
          fsPath: payload.path,
          isFolder: !!payload.isFolder,
        });
        break;

      case 'openSelectedInTabs': {
        const paths = parseSelectedPathsArg(arg);

        paths.forEach((pathValue) => {
          openFileInNewTab(pathValue, payload.projectName || getProjectNameByPath(pathValue), !!payload.isActiveProject);
        });

        clearSelection();
        break;
      }

      case 'collapseSelectedFolders': {
        const paths = parseSelectedPathsArg(arg);

        setExpandedPaths((prev) => {
          const next = new Set(prev);

          paths.forEach((targetPath) => {
            Array.from(next).forEach((itemPath) => {
              if (isPathInside(itemPath, targetPath)) {
                next.delete(itemPath);
              }
            });
          });

          return next;
        });

        setLoadingPaths((prev) => {
          const next = new Set(prev);

          paths.forEach((targetPath) => {
            Array.from(next).forEach((itemPath) => {
              if (isPathInside(itemPath, targetPath)) {
                next.delete(itemPath);
              }
            });
          });

          return next;
        });

        clearSelection();
        break;
      }

      case 'deleteSelectedItems': {
        const items = parseSelectedEntitiesArg(arg);

        if (items.length > 0) {
          vscode.postMessage({
            type: 'deleteSelectedFileEntities',
            items,
          });
        }

        clearSelection();
        break;
      }

      case 'openLink':
        vscode.postMessage({
          type: 'openExternalLink',
          fsPath: payload.path,
          platform: payload.platform,
          customDomain: payload.customDomain,
        });
        break;

      case 'revealInExplorer':
        vscode.postMessage({
          type: 'revealInExplorer',
          fsPath: arg || payload.path,
        });
        break;

      case 'delete':
        vscode.postMessage({
          type: 'removeProject',
          fsPath: payload.path,
        });
        break;

      case 'openFileToSide':
        if (isImageFile(payload.path)) {
          vscode.postMessage({
            type: 'openImageNativeToSide',
            fsPath: payload.path,
          });
        } else if (isExcelFile(payload.path)) {
          vscode.postMessage({
            type: 'previewWithExcelToSide',
            fsPath: payload.path,
            projectName: payload.projectName || '未知项目',
            isActiveProject: !!payload.isActiveProject,
          });
        } else if (isPdfFile(payload.path)) {
          vscode.postMessage({
            type: 'previewWithPdfToSide',
            fsPath: payload.path,
            projectName: payload.projectName || '未知项目',
          });
        } else {
          vscode.postMessage({
            type: payload.isActiveProject ? 'openFileNormalToSide' : 'openFileToSide',
            fsPath: payload.path,
            projectName: payload.projectName,
          });
        }
        break;

      case 'openFileInNewTab':
        if (isImageFile(payload.path)) {
          vscode.postMessage({
            type: 'openImageNative',
            fsPath: payload.path,
          });
        } else if (isExcelFile(payload.path)) {
          vscode.postMessage({
            type: 'previewWithExcel',
            fsPath: payload.path,
            projectName: payload.projectName || '未知项目',
            isActiveProject: !!payload.isActiveProject,
          });
        } else if (isPdfFile(payload.path)) {
          vscode.postMessage({
            type: 'previewWithPdf',
            fsPath: payload.path,
            projectName: payload.projectName || '未知项目',
          });
        } else {
          vscode.postMessage({
            type: payload.isActiveProject ? 'openFileNormalInNewTab' : 'openFileInNewTab',
            fsPath: payload.path,
            projectName: payload.projectName,
          });
        }
        break;

      case 'updateBranch':
        vscode.postMessage({
          type: 'updateSingleBranch',
          fsPath: payload.path,
        });
        break;

      case 'selectForCompare':
        vscode.postMessage({
          type: 'selectForCompare',
          fsPath: payload.path,
          projectName: payload.isActiveProject ? undefined : payload.projectName,
        });
        break;

      case 'compareWithSelected':
        vscode.postMessage({
          type: 'compareWithSelected',
          fsPath: payload.path,
          projectName: payload.isActiveProject ? undefined : payload.projectName,
        });
        break;

      case 'compareWithOldCode':
        vscode.postMessage({
          type: 'compareWithOldCode',
          fsPath: payload.path,
          projectName: payload.projectName || getProjectNameByPath(payload.path),
          status: (payload as any).status,
        });
        break;

      case 'discardFileChanges':
        vscode.postMessage({
          type: 'discardFileChanges',
          fsPath: payload.path,
          status: (payload as any).status,
        });
        break;

      case 'collapseFolderChildren': {
        const targetPath = payload.path;
        cancelRecursiveFolderExpand(targetPath);

        setExpandedPaths((prev) => {
          const next = new Set(prev);

          Array.from(next).forEach((itemPath) => {
            if (isPathInside(itemPath, targetPath)) {
              next.delete(itemPath);
            }
          });

          expandedPathsRef.current = next;

          return next;
        });

        setLoadingPaths((prev) => {
          const next = new Set(prev);

          Array.from(next).forEach((itemPath) => {
            if (isPathInside(itemPath, targetPath)) {
              next.delete(itemPath);
            }
          });

          return next;
        });

        break;
      }

      case 'expandFolderChildren':
        startRecursiveFolderExpand(payload.path, payload.projectName || getProjectNameByPath(payload.path));
        break;

      case 'searchInFolder':
        /**
         * 右键“查找文件内容”只是进入临时搜索页，不应该破坏上一层状态。
         *
         * 例如：
         * - 普通列表 -> 搜索 -> 返回普通列表；
         * - 专注模式 -> 搜索 -> 返回专注模式；
         * - 专注模式 + 锁定模式 -> 搜索 -> 返回专注模式 + 锁定模式。
         */
        if (!searchReturnStateRef.current) {
          searchReturnStateRef.current = {
            isFocusMode: isFocusModeRef.current,
            isFocusLocked: isFocusLockedRef.current,
            focusRootPath: focusRootPathRef.current,
            focusRootName: focusRootNameRef.current,
            searchTargetProject: searchTargetProjectRef.current,
          };
        }

        isSearchModeRef.current = true;
        isFocusModeRef.current = false;
        focusRootPathRef.current = '';
        focusRootNameRef.current = '';
        searchTargetProjectRef.current = payload;

        setSearchTargetProject(payload);
        setIsSearchMode(true);
        setIsFocusMode(false);
        setFocusRootPath('');
        setFocusRootName('');
        setFolderSearchQuery('');
        setFolderSearchResults([]);
        setFolderSearchTotalMatches(0);
        setFileNameSearchResults([]);
        setFolderSearchError('');
        setCurrentActiveMatch(0);
        break;

      case 'focusMode':
        enterFocusMode(payload, {
          locked: false,
        });
        break;

      default:
        break;
    }
  };

  const handleNextSearchMatch = () => {
    if (totalMatches === 0) return;

    setCurrentActiveMatch((prev) => (prev + 1) % totalMatches);
  };

  const handlePrevSearchMatch = () => {
    if (totalMatches === 0) return;

    setCurrentActiveMatch((prev) => (prev - 1 + totalMatches) % totalMatches);
  };

  function exitSearchOrFocusMode() {
    const searchReturnState = searchReturnStateRef.current;
    const shouldRevealActiveFile = isSearchModeRef.current && !isFocusModeRef.current;

    const revealCurrentActiveTreeItem = () => {
      if (!shouldRevealActiveFile) return;

      const activeFilePath = activeFilePathRef.current;

      if (!activeFilePath) return;

      selectedPathRef.current = activeFilePath;
      autoScrollTarget.current = activeFilePath;
      setSelectedPath(activeFilePath);

      window.setTimeout(() => {
        vscode.postMessage({
          type: 'revealCurrentActive',
          targetPath: activeFilePath,
        });
      }, 0);
    };

    if (searchReturnState) {
      searchReturnStateRef.current = null;

      isSearchModeRef.current = searchReturnState.isFocusMode;
      isFocusModeRef.current = searchReturnState.isFocusMode;
      isFocusLockedRef.current = searchReturnState.isFocusLocked;
      focusRootPathRef.current = searchReturnState.focusRootPath;
      focusRootNameRef.current = searchReturnState.focusRootName;
      searchTargetProjectRef.current = searchReturnState.searchTargetProject;

      setIsSearchMode(searchReturnState.isFocusMode);
      setIsFocusMode(searchReturnState.isFocusMode);
      setIsFocusLocked(searchReturnState.isFocusLocked);
      setFocusRootPath(searchReturnState.focusRootPath);
      setFocusRootName(searchReturnState.focusRootName);
      setSearchTargetProject(searchReturnState.searchTargetProject);
      setFolderSearchQuery('');
      setFolderSearchResults([]);
      setFolderSearchTotalMatches(0);
      setFileNameSearchResults([]);
      setFolderSearchError('');
      setIsSearchingFolder(false);
      setCurrentActiveMatch(0);

      if (searchReturnState.isFocusMode && searchReturnState.focusRootPath) {
        const rootPath = searchReturnState.focusRootPath;
        const missingPaths = Array.from(new Set([rootPath, ...expandedPathsRef.current])).filter(
          (pathValue) => isPathInside(pathValue, rootPath) && !dirChildrenRef.current[pathValue],
        );

        if (missingPaths.length > 0) {
          setLoadingPaths((prev) => new Set([...prev, ...missingPaths]));
          missingPaths.forEach((pathValue) => {
            requestReadDir(pathValue, searchReturnState.focusRootName || getProjectNameByPath(pathValue), true);
          });
        }
      }

      revealCurrentActiveTreeItem();
      return;
    }

    const exitingFocusMode = isFocusModeRef.current;
    const exitingFocusRootPath = focusRootPathRef.current;

    isSearchModeRef.current = false;
    isFocusModeRef.current = false;
    isFocusLockedRef.current = false;
    focusRootPathRef.current = '';
    focusRootNameRef.current = '';
    searchTargetProjectRef.current = null;

    setIsSearchMode(false);
    setIsFocusMode(false);
    setIsFocusLocked(false);
    setSearchTargetProject(null);
    setFocusRootPath('');
    setFocusRootName('');
    setFolderSearchQuery('');
    setFolderSearchResults([]);
    setFileNameSearchResults([]);
    setFolderSearchError('');
    setIsSearchingFolder(false);
    setCurrentActiveMatch(0);

    if (!exitingFocusMode || !exitingFocusRootPath) {
      normalDirChildrenBeforeFocusRef.current = {};
      revealCurrentActiveTreeItem();
      return;
    }

    /**
     * 退出专注模式后，资源管理器回到普通模式。
     * 这里不再恢复 / 重新读取之前展开的文件夹，统一收起所有文件夹，
     * 避免专注模式里的展开状态污染普通项目树。
     */
    collapseAllFolders({
      clearChildren: true,
    });

    normalDirChildrenBeforeFocusRef.current = {};
  }

  const renderTreeChildren = (parentPath: string, projectName: string, isActiveProject: boolean = false, highlightQuery: string = '') => {
    const children = dirChildren[parentPath];
    const isLoading = loadingPaths.has(parentPath);

    if (isLoading && !children) {
      return (
        <div className={styles['empty-node']}>
          <FontAwesomeIcon
            icon={faSpinner}
            spin
            style={{
              marginRight: '6px',
            }}
          />
          正在读取目录...
        </div>
      );
    }

    if (!children) {
      if (isFocusMode && focusRootPath && isPathInside(parentPath, focusRootPath)) {
        return (
          <div className={styles['empty-node']}>
            <FontAwesomeIcon
              icon={faSpinner}
              spin
              style={{
                marginRight: '6px',
              }}
            />
            正在读取目录...
          </div>
        );
      }

      return null;
    }

    const pendingCreateRow = renderPendingCreateRow(parentPath, projectName, isActiveProject);

    if (children.length === 0 && !pendingCreateRow) {
      return <div className={styles['empty-node']}>（空文件夹/无读取权限）</div>;
    }

    const normalizedParentPath = normalizeTreePath(parentPath);
    const isInsideMatchedSearchFolder =
      !!highlightQuery &&
      matchedFileNameSearchFolderPaths.some((matchedFolderPath) => {
        return isPathInside(normalizedParentPath, matchedFolderPath);
      });
    const visibleChildren =
      highlightQuery && !isInsideMatchedSearchFolder
        ? children.filter((child) => {
            return isFileNameSearchResultMatched(child, highlightQuery, searchTargetProject?.path || parentPath);
          })
        : children;

    if (visibleChildren.length === 0 && !pendingCreateRow) {
      return <div className={styles['empty-node']}>没有匹配的子项</div>;
    }

    return (
      <>
        {pendingCreateRow}
        {visibleChildren.map((child) => {
          const childPath = child.path;
          const isExpanded = expandedPaths.has(childPath);
          const childLoading = loadingPaths.has(childPath) && !dirChildren[childPath];
          const isRemote = childPath.startsWith('vscode-vfs') || childPath.startsWith('http');
          const elementId = `tree-node-${encodeURIComponent(childPath)}`;
          const renameInput = renderRenameInput(childPath);
          const dragEntity: DraggingEntity = {
            path: childPath,
            name: child.name,
            isFolder: !!child.isFolder,
            projectName,
          };

          if (child.isFolder) {
            return (
              <TreeDragDropContainer
                key={childPath}
                path={childPath}
                className={getDropTreeClassName(childPath)}
                entity={dragEntity}
                draggableEnabled={canDragEntity(childPath, isActiveProject)}
                dropTargetEnabled={isActiveProject}
                resolveDraggingEntity={resolveTreeDraggingEntity}
                canDrop={(entity) => canDropDraggingEntityToFolder(entity, childPath, isActiveProject)}
                onDragStart={handleDragStart}
                onDragOver={(entity) => handleDragOverFolder(entity, childPath, isActiveProject)}
                onDragLeave={() => handleDragLeaveFolder(childPath)}
                onDrop={(entity) => handleDropOnFolder(entity, childPath, isActiveProject)}
                onDragEnd={handleDragEnd}
                onExternalDragOver={() => handleExternalDragOverFolder(childPath, isActiveProject)}
                onExternalDragLeave={() => handleDragLeaveFolder(childPath)}
                onExternalFileDrop={(files, sourcePaths) => void handleExternalFileDrop(files, childPath, isActiveProject, sourcePaths)}
              >
                <>
                  <div
                    id={elementId}
                    data-tree-path={childPath}
                    data-tree-name={child.name}
                    data-tree-folder={child.isFolder ? 'true' : 'false'}
                    data-tree-parent-path={parentPath}
                    data-tree-status={child.status || ''}
                    data-tree-active-project={isActiveProject ? 'true' : 'false'}
                    data-tree-drag-handle="true"
                    className={`${styles['sub-item']} ${styles['clickable-sub']} ${
                      selectedPath === childPath || selectedItems.has(childPath) ? styles['selected'] : ''
                    } ${styles['search-name-sub-item']} ${draggingEntity?.path === childPath ? styles['dragging'] : ''} ${getDropClassName(childPath)}`}
                    onClick={(e) => {
                      if (isActiveProject && handleItemClick(e, childPath)) return;
                      handleToggleExpand(childPath, projectName, isRemote, e);
                    }}
                    onContextMenu={(e) =>
                      handleContextMenu(e, 'sub', {
                        path: childPath,
                        name: child.name,
                        isFolder: true,
                        isExpanded,
                        projectName,
                        isActiveProject,
                      } as ContextMenuPayload)
                    }
                  >
                    <div className={styles['tree-chevron']}>
                      {childLoading ? (
                        <FontAwesomeIcon
                          icon={faSpinner}
                          spin
                          className={styles['chevron-icon']}
                          style={{
                            opacity: 1,
                            color: 'var(--vscode-textLink-foreground)',
                          }}
                        />
                      ) : (
                        <FontAwesomeIcon icon={isExpanded ? faChevronDown : faChevronRight} className={styles['chevron-icon']} />
                      )}
                    </div>

                    <FileIcon fileName={child.name} isFolder isExpanded={isExpanded} className={`${styles['sub-icon']} ${styles['folder-icon']}`} />

                    {renderDragAwareTooltip(
                      getTreeTooltipContent(childPath, child, true),
                      renameInput || (
                        <span
                          className={styles['sub-name']}
                          style={{
                            display: 'inline-block',
                            alignItems: 'center',
                            pointerEvents: 'auto',
                          }}
                        >
                          {highlightQuery ? renderSearchNameHighlightText(child.name, highlightQuery) : child.name}
                        </span>
                      ),
                    )}

                    <FolderGitStatusDot status={child.status} />
                  </div>

                  {isExpanded && (
                    <div className={getTreeChildrenClassName(childPath, styles['search-name-tree-children'])}>
                      {renderTreeChildren(childPath, projectName, isActiveProject, highlightQuery)}
                    </div>
                  )}
                </>
              </TreeDragDropContainer>
            );
          }

          return (
            <TreeDragDropContainer
              key={childPath}
              path={childPath}
              entity={dragEntity}
              draggableEnabled={canDragEntity(childPath, isActiveProject)}
              dropTargetEnabled={false}
              resolveDraggingEntity={resolveTreeDraggingEntity}
              canDrop={() => false}
              onDragStart={handleDragStart}
              onDragOver={() => undefined}
              onDragLeave={() => undefined}
              onDrop={() => undefined}
              onDragEnd={handleDragEnd}
            >
              <div
                id={elementId}
                data-tree-path={childPath}
                data-tree-name={child.name}
                data-tree-folder={child.isFolder ? 'true' : 'false'}
                data-tree-parent-path={parentPath}
                data-tree-status={child.status || ''}
                data-tree-active-project={isActiveProject ? 'true' : 'false'}
                data-tree-drag-handle="true"
                className={`${styles['sub-item']} ${
                  selectedPath === childPath || selectedItems.has(childPath) ? styles['selected'] : ''
                } ${styles['search-name-sub-item-clickable']} ${draggingEntity?.path === childPath ? styles['dragging'] : ''}`}
                onClick={(e) => {
                  if (isActiveProject && handleItemClick(e, childPath)) return;
                  handleOpenFile(childPath, projectName, isActiveProject, e);
                }}
                onContextMenu={(e) =>
                  handleContextMenu(e, 'sub', {
                    path: childPath,
                    name: child.name,
                    isFolder: false,
                    projectName,
                    isActiveProject,
                    isRemote: childPath.startsWith('vscode-vfs://') || /^https?:\/\//i.test(childPath),
                    status: child.status,
                  } as any)
                }
              >
                <div className={styles['chevron-placeholder']}></div>

                <FileIcon fileName={child.name} status={child.status} className={styles['sub-icon']} />

                {renderDragAwareTooltip(
                  getTreeTooltipContent(childPath, child, false),
                  renameInput || (
                    <span
                      className={styles['sub-name']}
                      style={{
                        display: 'inline-block',
                        alignItems: 'center',
                        pointerEvents: 'auto',
                      }}
                    >
                      {highlightQuery ? renderSearchNameHighlightText(child.name, highlightQuery) : child.name}
                    </span>
                  ),
                )}

                <FileGitStatusBadge status={child.status} />
                {renderDiagnosticsBadge(child)}
              </div>
            </TreeDragDropContainer>
          );
        })}
      </>
    );
  };

  const renderStickyTreeNavigation = (items: StickyTreeItem[], placement: 'top' | 'bottom') => {
    if (items.length === 0) return null;

    return (
      <div className={`${styles['tree-sticky-layer']} ${styles[`tree-sticky-${placement}`]}`}>
        {items.map((item) => {
          const isExpanded = item.isFolder && expandedPaths.has(item.path);

          return (
            <div
              key={`${placement}-${item.path}`}
              role="button"
              tabIndex={0}
              className={styles['tree-sticky-row']}
              style={{
                paddingLeft: `${4 + item.depth * 14}px`,
              }}
              title={item.path}
              onClick={() => scrollToStickyTreeItem(item.path, placement)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return;

                event.preventDefault();
                scrollToStickyTreeItem(item.path, placement);
              }}
            >
              {item.isFolder ? (
                <button
                  type="button"
                  className={styles['tree-sticky-chevron']}
                  title={isExpanded ? '收起' : '展开'}
                  aria-label={isExpanded ? `收起 ${item.name}` : `展开 ${item.name}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    handleToggleExpand(item.path, getProjectNameByPath(item.path), isRemoteTreePath(item.path), event);
                  }}
                >
                  <FontAwesomeIcon icon={isExpanded ? faChevronDown : faChevronRight} className={styles['chevron-icon']} />
                </button>
              ) : (
                <div className={styles['chevron-placeholder']}></div>
              )}
              <FileIcon
                fileName={item.name}
                isFolder={item.isFolder}
                isExpanded={item.isFolder ? isExpanded : undefined}
                status={item.status}
                className={`${styles['sub-icon']} ${item.isFolder ? styles['folder-icon'] : ''}`}
              />
              <span className={styles['tree-sticky-name']}>{item.name}</span>
              {item.isFolder ? <FolderGitStatusDot status={item.status} /> : <FileGitStatusBadge status={item.status} />}
            </div>
          );
        })}
      </div>
    );
  };

  if (isInitLoading) {
    return <RecentProjectsSkeleton />;
  }

  return (
    <div className={styles['app-wrapper']}>
      <RecentProjectContextMenu
        visible={contextMenu.visible}
        x={contextMenu.x}
        y={contextMenu.y}
        type={contextMenu.type}
        payload={contextMenu.payload}
        selectedItems={contextMenu.selectedItems}
        onClose={() => {
          setContextMenu((current) => ({
            ...current,
            visible: false,
          }));
        }}
        onAction={executeMenuAction}
      />

      {isSearchMode && searchTargetProject ? (
        <SearchViewWrapper
          searchTargetProject={searchTargetProject}
          focusMode={isFocusMode}
          focusLocked={isFocusLocked}
          onLockFocusMode={lockCurrentFocusMode}
          onExitLockedFocusMode={exitLockedFocusMode}
          focusTree={
            isFocusMode && focusRootPath ? (
              <TreeDragDropContainer
                path={focusRootPath}
                className={`${styles['focus-tree-wrapper']} ${getDropTreeClassName(focusRootPath)}`}
                draggableEnabled={false}
                dropTargetEnabled
                canDrop={(entity) => canDropDraggingEntityToFolder(entity, focusRootPath, true)}
                onDragStart={() => undefined}
                onDragOver={(entity) => handleDragOverFolder(entity, focusRootPath, true)}
                onDragLeave={() => handleDragLeaveFolder(focusRootPath)}
                onDrop={(entity) => handleDropOnFolder(entity, focusRootPath, true)}
                onDragEnd={handleDragEnd}
                onExternalDragOver={() => handleExternalDragOverFolder(focusRootPath, true)}
                onExternalDragLeave={() => handleDragLeaveFolder(focusRootPath)}
                onExternalFileDrop={(files, sourcePaths) => void handleExternalFileDrop(files, focusRootPath, true, sourcePaths)}
              >
                {renderTreeChildren(focusRootPath, focusRootName || '当前项目', true)}
              </TreeDragDropContainer>
            ) : null
          }
          onBack={exitSearchOrFocusMode}
          folderSearchQuery={folderSearchQuery}
          setFolderSearchQuery={setFolderSearchQuery}
          folderSearchType={folderSearchType}
          setFolderSearchType={setFolderSearchType}
          folderSearchResults={folderSearchResults}
          setFolderSearchResults={setFolderSearchResults}
          fileNameSearchResults={fileNameSearchResults}
          setFileNameSearchResults={setFileNameSearchResults}
          folderSearchError={folderSearchError}
          setFolderSearchError={setFolderSearchError}
          isSearchingFolder={isSearchingFolder}
          totalMatches={totalMatches}
          currentActiveMatch={currentActiveMatch}
          setCurrentActiveMatch={setCurrentActiveMatch}
          lineStartIndexMap={lineStartIndexMap}
          flatMatchesList={flatMatchesList}
          expandedPaths={expandedPaths}
          selectedPath={selectedPath}
          setIsSearchMode={setIsSearchMode}
          handlePrevSearchMatch={handlePrevSearchMatch}
          handleNextSearchMatch={handleNextSearchMatch}
          handleToggleExpand={handleToggleExpand}
          handleOpenFile={handleOpenFile}
          renderTreeChildren={renderTreeChildren}
          executeContextMenuAction={executeMenuAction}
          canPasteFile={Boolean(copiedFilePath)}
          dirChildren={dirChildren}
          requestStickyReadDir={requestReadDir}
        />
      ) : (
        <>
          {projects.length > 0 && (
            <div className={styles['search-container']}>
              <div className={styles['search-box']}>
                <FontAwesomeIcon icon={faMagnifyingGlass} className={styles['search-magnify-icon']} />
                <input type="text" value={searchQuery} onChange={handleSearch} placeholder="搜索标题、文件夹、地址..." autoComplete="off" spellCheck="false" />
              </div>
            </div>
          )}

          <div className={styles['list-scroll-shell']}>
            <Scrollbar
              ref={listScrollbarRef}
              className={styles['list-container']}
              viewClassName={styles['list-view']}
              onScroll={scheduleStickyTreeNavigationUpdate}
            >
            {projects.length === 0 && !activeProjectToRender ? (
              <div className={styles['empty-state']}>
                <div className={styles['empty-text']}>暂无项目记录，请添加：</div>

                <div className={styles['bottom-bar']}>
                  <button
                    className={styles['action-btn']}
                    onClick={() =>
                      vscode.postMessage({
                        type: 'addLocal',
                      })
                    }
                  >
                    <FontAwesomeIcon icon={faFolderPlus} />
                    添加本地项目
                  </button>

                  <button
                    className={`${styles['action-btn']} ${styles['secondary']}`}
                    onClick={() =>
                      vscode.postMessage({
                        type: 'addRemote',
                      })
                    }
                  >
                    <FontAwesomeIcon icon={faGithub} />
                    添加远程仓库
                  </button>
                </div>
              </div>
            ) : (
              <>
                {isCurrentVisible &&
                  activeProjectToRender &&
                  (() => {
                    const p = activeProjectToRender;
                    const rootPath = p.fsPath;
                    const isRemote = p.fsPath.startsWith('vscode-vfs') || p.fsPath.startsWith('http');
                    const isGitlab = p.platform === 'gitlab' || p.fsPath.startsWith('vscode-vfs://gitlab');
                    const title = p.customName || p.name;
                    const displayPath = getDisplayPath(p);
                    const finalPath = p.customName ? `${p.name} • ${displayPath}` : displayPath;
                    const branch = branchMap[p.fsPath] || p.branch;
                    const isExpanded = expandedPaths.has(rootPath);
                    const projectIcon = isGitlab ? faGitlab : faGithub;
                    const rootLoading = loadingPaths.has(rootPath) && !dirChildren[rootPath];
                    const elementId = `tree-node-${encodeURIComponent(rootPath)}`;

                    return (
                      <TreeDragDropContainer
                        key={rootPath}
                        path={rootPath}
                        className={getDropTreeClassName(rootPath)}
                        draggableEnabled={false}
                        dropTargetEnabled
                        canDrop={(entity) => canDropDraggingEntityToFolder(entity, rootPath, true)}
                        onDragStart={() => undefined}
                        onDragOver={(entity) => handleDragOverFolder(entity, rootPath, true)}
                        onDragLeave={() => handleDragLeaveFolder(rootPath)}
                        onDrop={(entity) => handleDropOnFolder(entity, rootPath, true)}
                        onDragEnd={handleDragEnd}
                        onExternalDragOver={() => handleExternalDragOverFolder(rootPath, true)}
                        onExternalDragLeave={() => handleDragLeaveFolder(rootPath)}
                        onExternalFileDrop={(files, sourcePaths) => void handleExternalFileDrop(files, rootPath, true, sourcePaths)}
                      >
                        <>
                          <div
                            id={elementId}
                            data-tree-path={rootPath}
                            data-tree-name={title}
                            data-tree-folder="true"
                            data-tree-parent-path=""
                            data-tree-active-project="true"
                            className={`${styles['active-top-project']} ${
                              selectedPath === rootPath ? styles['selected'] : ''
                            } ${inHistory ? styles['in-history'] : styles['not-in-history']} ${getDropClassName(rootPath)}`}
                            onContextMenu={(e) =>
                              handleContextMenu(e, 'top', {
                                path: rootPath,
                                isRemote,
                                originalName: p.name,
                                customName: p.customName,
                                platform: p.platform || 'github',
                                customDomain: p.customDomain,
                                isActiveProject: true,
                                inHistory,
                              })
                            }
                            onClick={() => setSelectedPath(rootPath)}
                          >
                            <div className={`${styles['item-left']} ${styles['clickable-expand']}`} onClick={(e) => handleToggleExpand(rootPath, title, isRemote, e)}>
                              <div className={styles['tree-chevron']}>
                                {rootLoading ? (
                                  <FontAwesomeIcon
                                    icon={faSpinner}
                                    spin
                                    className={styles['chevron-icon']}
                                    style={{
                                      opacity: 1,
                                      color: 'inherit',
                                    }}
                                  />
                                ) : (
                                  <FontAwesomeIcon icon={isExpanded ? faChevronDown : faChevronRight} className={styles['chevron-icon']} />
                                )}
                              </div>

                              <div className={styles['info']}>
                                <div className={styles['title']}>
                                  {isRemote ? (
                                    <FontAwesomeIcon icon={projectIcon} className={`${styles['project-icon']} ${inHistory ? styles['icon-opened'] : ''}`} />
                                  ) : (
                                    <FileIcon fileName={title} isFolder isExpanded={isExpanded} className={`${styles['project-icon']} ${inHistory ? styles['icon-opened'] : ''}`} />
                                  )}

                                  {renderDragAwareTooltip(
                                    getRootProjectTooltipContent(rootPath, p),
                                    <span
                                      className={styles['project-name']}
                                      style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        pointerEvents: 'auto',
                                      }}
                                    >
                                      {title}
                                    </span>,
                                  )}

                                  {branch && (
                                    <span className={styles['branch-tag']} title={branch}>
                                      <FontAwesomeIcon icon={faCodeBranch} className={styles['branch-icon']} />
                                      <span className={styles['branch-text']}>{branch}</span>
                                    </span>
                                  )}
                                </div>

                                <div className={styles['path']}>{finalPath}</div>
                              </div>
                            </div>
                          </div>

                          {isExpanded && <div className={getTreeChildrenClassName(rootPath, styles['root-tree-children'])}>{renderTreeChildren(rootPath, title, true)}</div>}

                          <div className={styles['top-divider']}></div>
                        </>
                      </TreeDragDropContainer>
                    );
                  })()}

                <ul>
                  {filteredOtherProjects.map((p) => {
                    const rootPath = p.fsPath;
                    const isJustOpened = p.fsPath === lastOpenedPath;
                    const isRemote = p.fsPath.startsWith('vscode-vfs') || p.fsPath.startsWith('http');
                    const isGitlab = p.platform === 'gitlab' || p.fsPath.startsWith('vscode-vfs://gitlab');
                    const title = p.customName || p.name;
                    const displayPath = getDisplayPath(p);
                    const finalPath = p.customName ? `${p.name} • ${displayPath}` : displayPath;
                    const isExpanded = expandedPaths.has(rootPath);
                    const projectIcon = isGitlab ? faGitlab : faGithub;
                    const itemLoading = loadingPaths.has(rootPath) && !dirChildren[rootPath];
                    const branch = branchMap[p.fsPath] || p.branch;
                    const elementId = `tree-node-${encodeURIComponent(rootPath)}`;

                    return (
                      <li key={rootPath}>
                        <div
                          id={elementId}
                          data-tree-path={rootPath}
                          data-tree-name={title}
                          data-tree-folder="true"
                          data-tree-parent-path=""
                          data-tree-active-project="false"
                          className={`${styles['project-item']} ${isJustOpened ? styles['just-opened'] : ''} ${selectedPath === rootPath ? styles['selected'] : ''}`}
                          onDoubleClick={() => handleOpenProject(p.fsPath)}
                          onContextMenu={(e) =>
                            handleContextMenu(e, 'top', {
                              path: rootPath,
                              isRemote,
                              originalName: p.name,
                              customName: p.customName,
                              platform: p.platform || 'github',
                              customDomain: p.customDomain,
                              isActiveProject: false,
                            })
                          }
                          onClick={() => setSelectedPath(rootPath)}
                        >
                          <div className={`${styles['item-left']} ${styles['clickable-expand']}`} onClick={(e) => handleToggleExpand(rootPath, title, isRemote, e)}>
                            <div className={styles['tree-chevron']}>
                              {itemLoading ? (
                                <FontAwesomeIcon
                                  icon={faSpinner}
                                  spin
                                  className={styles['chevron-icon']}
                                  style={{
                                    opacity: 1,
                                    color: 'var(--vscode-textLink-foreground)',
                                  }}
                                />
                              ) : (
                                <FontAwesomeIcon icon={isExpanded ? faChevronDown : faChevronRight} className={styles['chevron-icon']} />
                              )}
                            </div>

                            <div className={styles['info']}>
                              <div className={styles['title']}>
                                {isRemote ? (
                                  <FontAwesomeIcon icon={projectIcon} className={`${styles['project-icon']} ${styles['icon-closed']}`} />
                                ) : (
                                  <FileIcon fileName={title} isFolder isExpanded={isExpanded} className={`${styles['project-icon']} ${styles['icon-closed']}`} />
                                )}

                                {renderDragAwareTooltip(
                                  getRootProjectTooltipContent(rootPath, p),
                                  <span
                                    className={styles['project-name']}
                                    style={{
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      pointerEvents: 'auto',
                                    }}
                                  >
                                    {title}
                                  </span>,
                                )}

                                {branch && (
                                  <span className={styles['branch-tag']} title={branch}>
                                    <FontAwesomeIcon icon={faCodeBranch} className={styles['branch-icon']} />
                                    <span className={styles['branch-text']}>{branch}</span>
                                  </span>
                                )}
                              </div>

                              <div className={styles['path']}>{finalPath}</div>
                            </div>
                          </div>

                          <div className={styles['item-actions']}>
                            <button className={`${styles['action-btn-icon']} ${styles['open-btn']}`} onClick={(e) => handleOpenCurrent(p.fsPath, e)} title="在当前窗口打开">
                              <FontAwesomeIcon icon={faArrowRightToBracket} />
                            </button>
                          </div>
                        </div>

                        {isExpanded && <div className={getTreeChildrenClassName(rootPath, styles['root-tree-children'])}>{renderTreeChildren(rootPath, title)}</div>}
                      </li>
                    );
                  })}
                </ul>

                {searchQuery && filteredOtherProjects.length === 0 && !isCurrentVisible && <div className={styles['no-match-msg']}>没有找到匹配的项目...</div>}

                {isCurrentVisible && activeProjectToRender && (
                  <TreeDragDropContainer
                    path={activeProjectToRender.fsPath}
                    className={`${styles['root-drop-spacer']} ${getDropTreeClassName(activeProjectToRender.fsPath)}`}
                    draggableEnabled={false}
                    dropTargetEnabled
                    canDrop={(entity) => canDropDraggingEntityToFolder(entity, activeProjectToRender.fsPath, true)}
                    onDragStart={() => undefined}
                    onDragOver={(entity) => handleDragOverFolder(entity, activeProjectToRender.fsPath, true)}
                    onDragLeave={() => handleDragLeaveFolder(activeProjectToRender.fsPath)}
                    onDrop={(entity) => handleDropOnFolder(entity, activeProjectToRender.fsPath, true)}
                    onDragEnd={handleDragEnd}
                    onExternalDragOver={() => handleExternalDragOverFolder(activeProjectToRender.fsPath, true)}
                    onExternalDragLeave={() => handleDragLeaveFolder(activeProjectToRender.fsPath)}
                    onExternalFileDrop={(files, sourcePaths) => void handleExternalFileDrop(files, activeProjectToRender.fsPath, true, sourcePaths)}
                  >
                    <div className={styles['root-drop-spacer-inner']} />
                  </TreeDragDropContainer>
                )}
              </>
            )}
            </Scrollbar>
            {isFocusMode && renderStickyTreeNavigation(topStickyTreeItems, 'top')}
            {isFocusMode && renderStickyTreeNavigation(bottomStickyTreeItems, 'bottom')}
          </div>

          {(projects.length > 0 || activeProjectToRender) && (
            <div className={styles['bottom-bar']}>
              <button
                className={styles['action-btn']}
                onClick={() =>
                  vscode.postMessage({
                    type: 'addLocal',
                  })
                }
                style={{
                  marginBottom: 0,
                }}
              >
                <FontAwesomeIcon icon={faFolderPlus} />
                添加本地
              </button>

              <button
                className={`${styles['action-btn']} ${styles['secondary']}`}
                onClick={() =>
                  vscode.postMessage({
                    type: 'addRemote',
                  })
                }
                style={{
                  marginBottom: 0,
                }}
              >
                <FontAwesomeIcon icon={faGithub} />
                添加远程
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}