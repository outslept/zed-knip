import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// TODO: I shouldn't need that? Why does it throw without it..
process.env.KNIP_DISABLE_RAW_TRANSFER ??= '1';

const serverModuleUrl = new URL('./server.js', import.meta.resolve('@knip/language-server'));
const { LanguageServer } = await import(serverModuleUrl);
const requireFromServer = createRequire(serverModuleUrl);

const { SESSION_LOADING } = await import(new URL('./constants.js', serverModuleUrl));
const { KNIP_CONFIG_LOCATIONS } = await import(pathToFileURL(requireFromServer.resolve('knip/session')));

const { DidChangeWatchedFilesNotification, MessageType } = requireFromServer('vscode-languageserver/node');
const { TextDocument } = requireFromServer('vscode-languageserver-textdocument');

const MAX_TOTAL_DEP_SNIPPETS = 30;
const MAX_DEP_SNIPPETS_PER_FILE = 3;
const END_OF_LINE_COL = 10000;

const CONTENTION_ICONS = {
  contention: '►',
  ambiguous: '‼︎',
  shadowed: '⊘',
  converged: '◇',
  winner: '✓',
  unused: '',
};

const ORIGIN_ROLES = {
  ambiguous: 'Competing binding',
  shadowed: 'Hidden binding',
  converged: 'Origin binding',
  winner: 'Winning binding',
  origin: 'Origin binding',
};

const LEGACY_CONTENTION_TOOLTIPS = {
  branching: 'Contention: branch location',
  conflict: 'Contention: conflict location',
};

const EXPORT_ISSUE_CODES = new Set([
  'exports',
  'types',
  'nsExports',
  'nsTypes',
  'enumMembers',
  'namespaceMembers',
]);

const DEP_SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

const PACKAGE_LOCKFILES = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
  ['bun.lockb', 'bun'],
  ['bun.lock', 'bun'],
];

const PACKAGE_MANAGERS = new Set(['pnpm', 'yarn', 'npm', 'bun']);

const REGEXP_ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;
const MD_ESCAPE_RE = /[\\[\]*_`~]/g;
const PACKAGE_NAME_RE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i;
const DEP_SECTION_RES = DEP_SECTIONS.map(section => new RegExp(`"${section}"\\s*:\\s*\\{`, 'g'));
const DEP_KEY_RE = /"((?:[^"\\]|\\.)*)"\s*:/g;
const collator = new Intl.Collator();

const DEFAULT_CONFIG = {
  enabled: true,
  requireConfig: false,
  deferSession: false,
  editor: {
    severity: 'default',
    exports: {
      codelens: { enabled: true },
      hover: { enabled: true, includeImportLocationSnippet: false, maxSnippets: 10, timeout: 300 },
      quickfix: { enabled: true, jsdocTags: ['@lintignore', '@internal', '@public'] },
      highlight: {
        dimExports: false,
        dimTypes: false,
        dimEnumMembers: false,
        dimDuplicates: false,
      },
    },
    dependencies: {
      hover: { enabled: true },
    },
  },
  imports: { enabled: true },
  exports: { enabled: true, contention: { enabled: true } },
};

function deepMerge(target, source) {
  const output = { ...target };

  for (const [key, value] of Object.entries(source ?? {})) {
    if (value && Object.getPrototypeOf(value) === Object.prototype) {
      output[key] = key in target ? deepMerge(target[key], value) : value;
    } else if (value !== undefined) {
      output[key] = value;
    }
  }

  return output;
}

const isWindowsDrivePath = value => value.length > 1 && value[1] === ':';

function normalizeWindowsDriveCase(value) {
  const drive = value[0];

  if (value[1] === ':' && value[2] === '/' && drive >= 'a' && drive <= 'z') {
    return `${drive.toUpperCase()}${value.slice(1)}`;
  }

  return value;
}

function alignWindowsDriveCase(filePath, referencePath) {
  if (!referencePath || !isWindowsDrivePath(referencePath) || !isWindowsDrivePath(filePath)) {
    return filePath;
  }

  const referenceDrive = referencePath.charCodeAt(0);
  const fileDrive = filePath.charCodeAt(0);

  if (referenceDrive !== fileDrive && (referenceDrive | 32) === (fileDrive | 32)) {
    return referencePath[0] + filePath.slice(1);
  }

  return filePath;
}

const toPosix = value =>
  normalizeWindowsDriveCase(value.includes('\\') ? value.replaceAll('\\', '/') : value);

const toRelativePosix = (filePath, rootPrefix) => {
  const posix = toPosix(filePath);

  return posix.startsWith(rootPrefix) ? posix.slice(rootPrefix.length) : posix;
};

function createLocation(filePath, line, col) {
  const targetLine = Math.max(0, (line ?? 1) - 1);
  const targetCol = Math.max(0, (col ?? 1) - 1);

  return {
    uri: pathToFileURL(filePath).toString(),
    range: {
      start: { line: targetLine, character: targetCol },
      end: { line: targetLine, character: targetCol },
    },
  };
}

const escapeRegExp = str => str.replace(REGEXP_ESCAPE_RE, '\\$&');

const identifierPattern = identifier =>
  new RegExp(`(?<![\\p{ID_Continue}$])${escapeRegExp(identifier)}(?![\\p{ID_Continue}$])`, 'gu');

const escapeMd = text => {
  const s = text.includes('<') ? text.replaceAll('<', '‹') : text;

  return s.replace(MD_ESCAPE_RE, '\\$&');
};

function formatHighlightedLinkText(text, matchRegex, boldText) {
  const chunks = text.split(matchRegex);

  if (chunks.length <= 1) return escapeMd(text);

  const escapedBold = `**${escapeMd(boldText)}**`;
  let result = '';

  for (let i = 0; i < chunks.length; i++) {
    if (chunks[i]) result += escapeMd(chunks[i]);

    if (i < chunks.length - 1) result += escapedBold;
  }

  return result || escapeMd(text);
}

function lineHasExportKeyword(lines, lineIndex) {
  if (lineIndex < 0 || lineIndex >= lines.length) return false;

  if (/\bexport\b/.test(lines[lineIndex])) return true;

  const previous = lines[lineIndex - 1]?.trim();

  return previous !== undefined && /\bexport(?:\s+default)?\s*$/.test(previous);
}

function findDeclarationLineAbove(lines, fromLine, pattern) {
  for (let line = fromLine; line >= 0; line--) {
    if (pattern.test(lines[line])) return line;
  }

  return -1;
}

function findDiagnosticDeclarationLine(lines, identifier, origLine) {
  const maxLine = Math.min(lines.length - 1, origLine + 4);

  for (let line = origLine; line <= maxLine; line++) {
    if (lines[line]?.includes(identifier)) return line;
  }

  const minLine = Math.max(0, origLine - 2);

  for (let line = minLine; line < origLine; line++) {
    if (lines[line]?.includes(identifier)) return line;
  }

  return -1;
}

/**
 * Build contention descriptor tree matching @knip/vscode ExportsTreeViewProvider
 * @param {any} details
 * @param {string} root
 */
export function createContentionDescriptors(details, root) {
  const rootPrefix = `${toPosix(root)}/`;
  const toRel = p => toRelativePosix(p, rootPrefix);

  const createBindingRow = (binding, icon, role) => {
    const tooltip = `${role}: ${binding.identifier}`;

    if (!path.isAbsolute(binding.filePath)) {
      return { label: `${binding.filePath}:${binding.identifier}`, tooltip };
    }

    return { filePath: binding.filePath, line: binding.line, col: binding.col, icon, tooltip };
  };

  const sortChildren = children => {
    if (!children[0]?.filePath) return children;

    return children.sort((a, b) =>
      a.filePath && b.filePath ? collator.compare(a.filePath, b.filePath) : 0
    );
  };

  if (!details?.sites?.length) {
    const rows = [];

    for (const filePath of details?.branching ?? []) {
      rows.push({
        filePath,
        icon: CONTENTION_ICONS.converged,
        tooltip: LEGACY_CONTENTION_TOOLTIPS.branching,
      });
    }

    for (const filePath of details?.conflict ?? []) {
      rows.push({
        filePath,
        icon: CONTENTION_ICONS.ambiguous,
        tooltip: LEGACY_CONTENTION_TOOLTIPS.conflict,
      });
    }

    return rows;
  }

  const rows = [];

  for (const site of details.sites) {
    const relSite = toRel(site.filePath);
    const icon = CONTENTION_ICONS[site.kind] ?? CONTENTION_ICONS.contention;
    const role = ORIGIN_ROLES[site.kind] ?? ORIGIN_ROLES.origin;
    const origins = site.origins ?? [];
    const count = origins.length;
    let tooltip = `Contention at ${relSite}: ${site.identifier}`;

    if (site.kind === 'ambiguous') {
      tooltip = `Ambiguous at ${relSite}: ${site.identifier} resolves to ${count} binding${count === 1 ? '' : 's'}`;
    } else if (site.kind === 'shadowed') {
      tooltip = `Shadowing at ${relSite}: ${site.identifier} hides ${count} binding${count === 1 ? '' : 's'}`;
    } else if (site.kind === 'converged') {
      const sources = (site.sources ?? []).map(toRel).join(', ');
      tooltip = `Converged at ${relSite}: ${site.identifier} arrives through ${sources}`;
    }

    const children = [];

    if (site.winner) {
      children.push(createBindingRow(site.winner, CONTENTION_ICONS.winner, ORIGIN_ROLES.winner));
    }

    for (const origin of origins) children.push(createBindingRow(origin, icon, role));

    rows.push({
      filePath: site.filePath,
      line: site.line,
      col: site.col,
      icon,
      tooltip,
      children: sortChildren(children),
    });
  }

  return rows;
}

function getContentionSummary(filePath, details, root) {
  if (!details) return undefined;

  if (!details.sites?.length) {
    const count = (details.branching?.length ?? 0) + (details.conflict?.length ?? 0);

    return count > 0 ? `contention ${count}x` : undefined;
  }

  const firstSite = details.sites[0];
  let sameKindCount = 0;

  for (const site of details.sites) {
    if (site.kind === firstSite.kind) sameKindCount++;
  }

  const countSuffix = sameKindCount > 1 ? ` ${sameKindCount}x` : '';
  const rootPrefix = `${toPosix(root)}/`;

  const atSuffix =
    toPosix(firstSite.filePath) === toPosix(filePath)
      ? ''
      : ` at ${toRelativePosix(firstSite.filePath, rootPrefix)}`;

  const kindLabel = firstSite.kind === 'shadowed' ? 'shadowing' : firstSite.kind;

  return `${kindLabel}${countSuffix}${atSuffix}`;
}

/**
 * Format the export description shown by @knip/vscode ExportsTreeViewProvider
 * @param {string} filePath
 * @param {any} _export
 * @param {any} details
 * @param {string} root
 */
export function formatExportDescription(filePath, _export, details, root) {
  const importedCount = _export.importLocations?.length ?? 0;
  const summary = getContentionSummary(filePath, details, root);

  const icon = summary
    ? CONTENTION_ICONS.contention
    : importedCount > 0
      ? ''
      : CONTENTION_ICONS.unused;

  const parts = [`imported ${importedCount}x`];

  if (summary) parts.push(summary);

  return `${icon} ${parts.join(' / ')}`;
}

export class ZedKnipServer extends LanguageServer {
  constructor() {
    super();
    this.cachedConfig = null;
    this.rawDiagnostics = new Map();
  }

  setupHandlers() {
    const origOnInitialize = this.connection.onInitialize.bind(this.connection);
    this.connection.onInitialize = handler => {
      origOnInitialize(params => {
        const uri = params.workspaceFolders?.[0]?.uri;

        if (uri && params.initializationOptions?.cwd) {
          const base = fileURLToPath(uri);
          const rawCwd = String(params.initializationOptions.cwd).trim();

          if (rawCwd) {
            params.initializationOptions.cwd = path.isAbsolute(rawCwd)
              ? path.normalize(rawCwd)
              : path.resolve(base, rawCwd);
          } else {
            params.initializationOptions.cwd = undefined;
          }
        }

        const result = handler(params);
        result.capabilities = {
          ...result.capabilities,
          hoverProvider: true,
          inlayHintProvider: true,
          executeCommandProvider: {
            commands: ['knip.installDependency'],
          },
        };

        return result;
      });
    };

    const origOnInitialized = this.connection.onInitialized.bind(this.connection);
    this.connection.onInitialized = handler => {
      origOnInitialized(params => {
        Promise.resolve(
          this.connection.client.register(DidChangeWatchedFilesNotification.type, {
            watchers: [{ globPattern: '**/*' }],
          })
        )
          .then(() => this.connection.console.log('Registered file watcher for workspace'))
          .catch(error => this.connection.console.warn(`Failed to register file watcher: ${error}`));

        return handler(params);
      });
    };

    const origSendDiagnostics = this.connection.sendDiagnostics.bind(this.connection);
    this.connection.sendDiagnostics = params => {
      const diagnostics = params.diagnostics ?? [];
      this.rawDiagnostics.set(params.uri, diagnostics);

      return origSendDiagnostics({
        ...params,
        diagnostics: this.filterDiagnosticsForDocument(params.uri, diagnostics),
      });
    };

    super.setupHandlers();

    this.documents.onDidChangeContent(event => {
      const uri = event.document.uri;
      const raw = this.rawDiagnostics.get(uri);

      if (raw) this.connection.sendDiagnostics({ uri, diagnostics: raw });
    });

    this.documents.onDidSave(event => {
      this.handleFileChanges({ changes: [{ uri: event.document.uri, type: 2 }] });
    });

    this.connection.onHover(params => this.handleHover(params));
    this.connection.onRequest('textDocument/inlayHint', params => this.handleInlayHints(params));
    this.connection.onExecuteCommand(params => this.handleExecuteCommand(params));
  }

  filterDiagnosticsForDocument(uri, diagnostics) {
    if (!diagnostics.length || !uri.startsWith('file:')) return diagnostics;
    let text;
    const openDoc = this.documents.get(uri);

    if (openDoc) {
      text = openDoc.getText();
    } else {
      try {
        text = readFileSync(this.normalizeUriToFilePath(uri), 'utf8');
      } catch {
        return diagnostics;
      }
    }

    if (!text) return diagnostics;

    const lines = text.split(/\r?\n/);
    const configuredTags = this.cachedConfig?.editor?.exports?.quickfix?.jsdocTags;

    const tags = Array.isArray(configuredTags)
      ? configuredTags
      : DEFAULT_CONFIG.editor.exports.quickfix.jsdocTags;

    return diagnostics.filter(diag => {
      const code = String(diag.code ?? '');

      if (!EXPORT_ISSUE_CODES.has(code)) return true;

      const messageMatch = /^[^:]+:\s*(\S+?)(?:\s+\((.+)\))?$/.exec(diag.message ?? '');
      const identifier = messageMatch?.[1];

      if (!identifier) return true;
      const parentSymbol = messageMatch?.[2];

      const origLine = diag.range?.start?.line ?? 0;
      const declLine = findDiagnosticDeclarationLine(lines, identifier, origLine);

      if (declLine === -1) return false;

      let isStillExported;

      if (code === 'enumMembers' || code === 'namespaceMembers') {
        const parentName = parentSymbol ? escapeRegExp(parentSymbol) : '\\w+';

        const parentPattern =
          code === 'enumMembers'
            ? new RegExp(`\\benum\\s+${parentName}\\b`)
            : new RegExp(`\\b(?:namespace|module)\\s+${parentName}\\b`);

        const parentLine = findDeclarationLineAbove(lines, declLine, parentPattern);
        const parentExported = parentLine !== -1 && lineHasExportKeyword(lines, parentLine);
        isStillExported =
          parentExported && (code === 'enumMembers' || lineHasExportKeyword(lines, declLine));
      } else {
        isStillExported = lineHasExportKeyword(lines, declLine);
      }

      if (!isStillExported) return false;

      let commentLine = declLine - 1;

      while (commentLine >= 0 && lines[commentLine].trim() === '') commentLine--;

      if (commentLine >= 0 && lines[commentLine].trim().endsWith('*/')) {
        const startLimit = Math.max(0, commentLine - 15);

        for (let line = commentLine; line >= startLimit; line--) {
          const commentText = lines[line];

          if (tags.some(tag => commentText.includes(tag))) return false;

          if (commentText.includes('/**') || commentText.includes('/*')) break;
        }
      }

      return true;
    });
  }

  hasKnipConfig(cwd, configFilePath) {
    if (configFilePath) {
      const candidate = path.isAbsolute(configFilePath)
        ? configFilePath
        : path.join(cwd, configFilePath);

      return existsSync(candidate);
    }

    for (const location of KNIP_CONFIG_LOCATIONS) {
      if (existsSync(path.join(cwd, location))) return true;
    }

    try {
      const pkg = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8'));

      if (pkg && Object.hasOwn(pkg, 'knip')) return true;
    } catch {}

    return false;
  }

  async start() {
    if (this.session) return;
    const revision = this.revision;

    if (this.cwd && !existsSync(path.join(this.cwd, 'package.json'))) return;
    const config = await this.getConfig();

    if (revision !== this.revision) return;

    if (config.enabled === false) return;

    if (config.requireConfig && this.cwd && !this.hasKnipConfig(this.cwd, config.configFilePath)) return;

    return super.start();
  }

  publishDiagnostics(newDiags) {
    super.publishDiagnostics(newDiags);
    this.connection.sendRequest('workspace/inlayHint/refresh').catch(() => {});
  }

  normalizeUriToFilePath(uri) {
    return alignWindowsDriveCase(fileURLToPath(uri), this.cwd);
  }

  async getConfig() {
    let userConfig = this.initConfig ?? {};

    try {
      const workspaceConfig = await this.connection.workspace.getConfiguration('knip');
      userConfig = deepMerge(userConfig, workspaceConfig);
    } catch {}

    this.cachedConfig = deepMerge(DEFAULT_CONFIG, userConfig);

    return this.cachedConfig;
  }

  async handleFileChanges(params) {
    const changes = params.changes;
    const filteredChanges = [];
    const cwdDrive = this.cwd && isWindowsDrivePath(this.cwd) ? this.cwd[0] : '';
    const cwdDriveLower = cwdDrive ? cwdDrive.charCodeAt(0) | 32 : 0;

    for (let i = 0; i < changes.length; i++) {
      const change = changes[i];
      const uri = change.uri;

      if (!uri.startsWith('file:')) continue;

      const posixUri = uri.includes('\\') ? uri.replaceAll('\\', '/') : uri;

      if (posixUri.includes('/.git/') || posixUri.includes('/node_modules/')) continue;

      if (cwdDrive) {
        const filePath = fileURLToPath(uri);

        if (isWindowsDrivePath(filePath) && (filePath.charCodeAt(0) | 32) === cwdDriveLower) {
          change.uri = pathToFileURL(cwdDrive + filePath.slice(1)).toString();
        }
      }

      filteredChanges.push(change);
    }

    if (filteredChanges.length === 0) return;

    return super.handleFileChanges({ changes: filteredChanges });
  }

  getOrLoadDocument(filePath) {
    const uri = pathToFileURL(filePath).toString();
    const openDoc = this.documents.get(uri);

    if (openDoc) return openDoc;

    try {
      const content = readFileSync(filePath, 'utf8');

      return TextDocument.create(uri, 'plaintext', 0, content);
    } catch {
      return undefined;
    }
  }

  getDocumentText(filePath) {
    const uri = pathToFileURL(filePath).toString();
    const openDoc = this.documents.get(uri);

    if (openDoc) return openDoc.getText();

    try {
      return readFileSync(filePath, 'utf8');
    } catch {
      return undefined;
    }
  }

  async handleHover(params) {
    if (!this.session) return null;
    const uri = params.textDocument.uri;

    if (!uri.startsWith('file:')) return null;

    const config = await this.getConfig();
    const filePath = this.normalizeUriToFilePath(uri);
    const root = toPosix(this.cwd ?? process.cwd());
    const position = params.position;

    if (path.basename(filePath) === 'package.json') {
      if (!config.editor?.dependencies?.hover?.enabled) return null;

      return this.getDependencyHoverContent(filePath, position, root);
    }

    const isShowContention = config.exports?.contention?.enabled !== false;
    const file = this.getFileDescriptor(filePath, { isShowContention });

    if (!file || file === SESSION_LOADING) return null;

    if (config.editor?.exports?.hover?.enabled) {
      const _export = this.findExportAtPosition(file, position);

      if (_export) {
        const maxSnippets = config.editor.exports.hover.maxSnippets ?? 10;
        const timeout = config.editor.exports.hover.timeout ?? 300;
        const includeImportLocationSnippet = config.editor.exports.hover.includeImportLocationSnippet ?? false;
        const parts = [];

        if (_export.importLocations.length > 0) {
          let snippets = [];

          if (maxSnippets !== 0) {
            snippets = this.collectExportHoverSnippets(_export.identifier, _export.importLocations, {
              timeout,
              includeImportLocationSnippet,
            });
          }

          parts.push(this.renderExportHover(_export, root, snippets, maxSnippets));
        } else if (_export.entryPaths?.size > 0) {
          parts.push(this.renderExportHoverEntryPaths(_export, toPosix(filePath), root));
        }

        const contentionDetails = file.contention?.[_export.identifier];

        if (contentionDetails) {
          const contentionMd = this.renderContentionHover(filePath, _export, contentionDetails, root);

          if (contentionMd) parts.push(contentionMd);
        }

        if (parts.length > 0) {
          return {
            contents: {
              kind: 'markdown',
              value: parts.length === 1 ? parts[0] : parts.join('\n\n---\n\n'),
            },
          };
        }
      }
    }

    const cycleHover = this.getImportCycleHoverAtPosition(file, position, root);

    if (cycleHover) {
      return {
        contents: {
          kind: 'markdown',
          value: cycleHover,
        },
      };
    }

    return null;
  }

  findExportAtPosition(file, position) {
    const exportsList = file.exports;

    if (!exportsList?.length) return undefined;
    const posLine = position.line;
    const posChar = position.character;
    let lineFallback;

    for (let i = 0; i < exportsList.length; i++) {
      const _export = exportsList[i];

      if (posLine === _export.line - 1) {
        const col = _export.col - 1;
        const identifier = _export.identifier;

        if (identifier === 'default') return _export;

        if (posChar >= col && posChar <= col + identifier.length) return _export;

        if (
          !lineFallback ||
          (!file.contention?.[lineFallback.identifier] && file.contention?.[identifier]) ||
          (!lineFallback.importLocations?.length && _export.importLocations?.length)
        ) {
          lineFallback = _export;
        }
      }

      const subExports = _export.exports;

      if (subExports?.length) {
        for (let j = 0; j < subExports.length; j++) {
          const subExport = subExports[j];

          if (posLine === subExport.line - 1) {
            const col = subExport.col - 1;
            const identifier = subExport.identifier;

            if (posChar >= col && posChar <= col + identifier.length) return subExport;

            if (!lineFallback) lineFallback = subExport;
          }
        }
      }
    }

    return lineFallback;
  }

  getImportCycleHoverAtPosition(file, position, root) {
    if (!file.cycles?.length || !file.internalImports?.length) return null;
    const rootPrefix = `${root}/`;
    const imports = file.internalImports;
    const cycles = file.cycles;

    for (let i = 0; i < imports.length; i++) {
      const _import = imports[i];

      if (_import.importLine === undefined || position.line !== _import.importLine - 1) continue;
      const targetPosix = toPosix(_import.filePath);

      for (let j = 0; j < cycles.length; j++) {
        const cycle = cycles[j];

        if (toPosix(cycle[1]) === targetPosix) {
          const chain = cycle
            .map(p => {
              const rel = toRelativePosix(p, rootPrefix);
              const uri = pathToFileURL(p).toString();

              return `- [\`${escapeMd(rel)}\`](${uri})`;
            })
            .join('\n');

          return `**↻ Circular dependency**\n\n${chain}`;
        }
      }
    }

    return null;
  }

  collectExportHoverSnippets(identifier, locations, options = {}) {
    const { timeout = 300, includeImportLocationSnippet = false } = options;

    if (!Array.isArray(locations) || locations.length === 0) return [];

    const startTime = Date.now();
    const snippets = [];
    const seen = new Set();
    const linesCache = new Map();
    const wordRegex = identifierPattern(identifier);
    const idLen = identifier.length;

    for (let index = 0; index < locations.length; index++) {
      const location = locations[index];

      if (!location?.filePath) continue;

      if (timeout > 0 && Date.now() - startTime > timeout) break;

      let lines = linesCache.get(location.filePath);

      if (!lines) {
        const text = this.getDocumentText(location.filePath);

        if (!text) continue;
        lines = text.split(/\r?\n/);
        linesCache.set(location.filePath, lines);
      }

      const zeroLine = Math.max((location.line ?? 1) - 1, 0);
      const zeroChar = Math.max((location.col ?? 1) - 1, 0);
      const fileSnippets = [];
      snippets[index] = fileSnippets;

      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        const text = lines[lineIdx];

        if (!text.includes(identifier)) continue;

        wordRegex.lastIndex = 0;
        let match;

        while ((match = wordRegex.exec(text)) !== null) {
          const char = match.index;
          const endChar = char + idLen;

          if (!includeImportLocationSnippet && lineIdx === zeroLine && zeroChar >= char && zeroChar <= endChar) {
            continue;
          }

          const dedupeKey = `${location.filePath}:${lineIdx}`;

          if (seen.has(dedupeKey)) break;
          seen.add(dedupeKey);

          const start = Math.max(0, char - 30);
          const end = Math.min(text.length, endChar + 30);
          let snippet = text.slice(start, end);
          const trimStart = snippet.length - snippet.trimStart().length;
          const trimEnd = snippet.length - snippet.trimEnd().length;
          snippet = snippet.trim();

          if (start > 0 && trimStart === 0) snippet = `…${snippet}`;

          if (end < text.length && trimEnd === 0) snippet = `${snippet}…`;

          if (snippet.length > 60) snippet = `${snippet.slice(0, 60).trimEnd()}…`;

          fileSnippets.push({ line: lineIdx + 1, col: char + 1, snippet });
          break;
        }
      }

      if (fileSnippets.length > 1) {
        fileSnippets.sort((a, b) => a.line - b.line || a.col - b.col);
      }
    }

    return snippets;
  }

  renderExportHover(_export, root, snippets, maxSnippets) {
    const { identifier, importLocations } = _export;
    const uniqueFiles = new Set();

    for (let i = 0; i < importLocations.length; i++) {
      uniqueFiles.add(toPosix(importLocations[i].filePath));
    }

    const refs = uniqueFiles.size;
    const identifierMatch = identifierPattern(identifier);
    const rootPrefix = `${root}/`;
    const lines = [`${refs} file${refs > 1 ? 's' : ''} import${refs > 1 ? '' : 's'} **${escapeMd(identifier)}**`];

    const len = importLocations.length;
    const sortedIndices = Array.from({ length: len }, (_, i) => i);
    sortedIndices.sort((a, b) => collator.compare(importLocations[a].filePath, importLocations[b].filePath));

    let lastFilePath = '';

    for (let i = 0; i < sortedIndices.length; i++) {
      const index = sortedIndices[i];
      const loc = importLocations[index];
      const posixPath = toPosix(loc.filePath);
      const uri = pathToFileURL(loc.filePath).toString();
      const position = loc.line && loc.col ? `#${loc.line},${loc.col}` : loc.line ? `#${loc.line}` : '';
      const relativePath = toRelativePosix(posixPath, rootPrefix);

      if (posixPath !== lastFilePath) {
        lines.push(`[${escapeMd(relativePath)}](${uri}${position})`);
        lastFilePath = posixPath;
      }

      const snippetsForFile = snippets[index];

      if (!snippetsForFile?.length) continue;

      const limitedSnippets = maxSnippets < 0 ? snippetsForFile : snippetsForFile.slice(0, maxSnippets);

      for (let j = 0; j < limitedSnippets.length; j++) {
        const snippet = limitedSnippets[j];

        if (!snippet.snippet.includes(identifier)) continue;
        const linkText = formatHighlightedLinkText(snippet.snippet, identifierMatch, identifier);
        const lineCode = String(snippet.line).padStart(4, '\u00A0');
        lines.push(`\`${lineCode}\`\u00A0\u00A0[${linkText}](${uri}#${snippet.line},${snippet.col})`);
      }

      if (maxSnippets > 0 && snippetsForFile.length > maxSnippets) {
        const remaining = snippetsForFile.length - maxSnippets;
        lines.push(`…and ${remaining} more`);
      }
    }

    return lines.join('\\\n');
  }

  renderExportHoverEntryPaths(_export, filePath, root) {
    const { identifier, entryPaths } = _export;
    const entryPathsArray = Array.from(entryPaths, p => toPosix(p));
    const isEntryFile = entryPathsArray.length === 1 && entryPathsArray[0] === filePath;
    const rootPrefix = `${root}/`;

    const header = isEntryFile
      ? `No files import **${escapeMd(identifier)}**; exported by entry file`
      : `No files import **${escapeMd(identifier)}**; re-exported by ${entryPathsArray.length} entry file${entryPathsArray.length > 1 ? 's' : ''}:`;

    if (isEntryFile) return header;

    const listItems = entryPathsArray.map(entryPath => {
      const url = pathToFileURL(entryPath).toString();
      const text = toRelativePosix(entryPath, rootPrefix);

      return `- [${escapeMd(text)}](${url})`;
    });

    return `${header}\n\n${listItems.join('\n')}`;
  }

  renderContentionHover(filePath, _export, contentionDetails, root) {
    const descriptors = createContentionDescriptors(contentionDetails, root);

    if (descriptors.length === 0) return null;
    const rootPrefix = `${toPosix(root)}/`;
    const summary = formatExportDescription(filePath, _export, contentionDetails, root);

    const formatLink = row => {
      if (!row.filePath) return `\`${escapeMd(row.label)}\``;
      const rel = toRelativePosix(row.filePath, rootPrefix);
      const uri = pathToFileURL(row.filePath).toString();
      const pos = row.line && row.col ? `#${row.line},${row.col}` : row.line ? `#${row.line}` : '';

      return `[${escapeMd(rel)}](${uri}${pos})`;
    };

    const lines = [];

    for (let i = 0; i < descriptors.length; i++) {
      const row = descriptors[i];
      lines.push(`- ${row.icon} ${row.tooltip} (${formatLink(row)})`);

      if (row.children?.length) {
        for (let j = 0; j < row.children.length; j++) {
          const child = row.children[j];
          const prefix = child.icon ? `${child.icon} ` : '';
          lines.push(`  - ${prefix}${formatLink(child)} — ${child.tooltip}`);
        }
      }
    }

    return `**► Export Contention** (${summary})\n\n${lines.join('\n')}`;
  }

  getDependencyHoverContent(filePath, position, root) {
    const doc = this.getOrLoadDocument(filePath);

    if (!doc) return null;

    const packageName = this.findDependencyAtPosition(doc, position);

    if (!packageName) return null;

    const pkgResult = this.getPackageJsonDescriptor();

    if (!pkgResult || pkgResult === SESSION_LOADING) return null;

    const usage = pkgResult.dependenciesUsage?.[packageName];

    if (!usage || usage.imports.length === 0) return null;

    const workspaceDir = `${toPosix(path.dirname(filePath))}/`;
    const imports = usage.imports.filter(_import => toPosix(_import.filePath).startsWith(workspaceDir));

    if (imports.length === 0) return null;

    const snippets = this.collectDependencySnippets(imports);
    const md = this.renderDependencyHover({ packageName, imports }, root, snippets);

    if (!md) return null;

    return {
      contents: {
        kind: 'markdown',
        value: md,
      },
    };
  }

  findDependencyAtPosition(document, position) {
    const text = document.getText();
    let manifest;

    try {
      manifest = JSON.parse(text);
    } catch {
      return undefined;
    }

    const offset = document.offsetAt(position);

    for (let i = 0; i < DEP_SECTIONS.length; i++) {
      if (!manifest?.[DEP_SECTIONS[i]]) continue;
      const regex = DEP_SECTION_RES[i];
      regex.lastIndex = 0;
      const sectionMatch = regex.exec(text);

      if (!sectionMatch) continue;

      const sectionStart = sectionMatch.index;

      if (offset < sectionStart) continue;

      let braceCount = 1;
      let sectionEnd = sectionStart + sectionMatch[0].length;

      while (braceCount > 0 && sectionEnd < text.length) {
        const ch = text[sectionEnd];

        if (ch === '{') braceCount++;
        else if (ch === '}') braceCount--;
        sectionEnd++;
      }

      if (offset > sectionEnd) continue;

      DEP_KEY_RE.lastIndex = sectionStart + sectionMatch[0].length;
      let keyMatch;

      while ((keyMatch = DEP_KEY_RE.exec(text)) !== null && keyMatch.index < sectionEnd) {
        const keyStart = keyMatch.index + 1;
        const keyEnd = keyStart + keyMatch[1].length;

        if (offset >= keyStart && offset <= keyEnd) return keyMatch[1];
      }

      return undefined;
    }

    return undefined;
  }

  collectDependencySnippets(imports) {
    const snippets = [];
    const seen = new Set();
    const linesCache = new Map();

    for (let i = 0; i < imports.length; i++) {
      const _import = imports[i];

      if (!_import.filePath) continue;
      const dedupeKey = `${_import.filePath}:${_import.line ?? 'ref'}`;

      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      if (_import.line === undefined) {
        snippets.push({ filePath: _import.filePath, line: undefined, col: undefined, snippet: undefined });
        continue;
      }

      let lines = linesCache.get(_import.filePath);

      if (!lines) {
        const text = this.getDocumentText(_import.filePath);

        if (!text) continue;
        lines = text.split(/\r?\n/);
        linesCache.set(_import.filePath, lines);
      }

      const lineIndex = _import.line - 1;

      if (lineIndex < 0 || lineIndex >= lines.length) continue;
      snippets.push({
        filePath: _import.filePath,
        line: _import.line,
        col: _import.col,
        snippet: lines[lineIndex].trim(),
      });
    }

    return snippets;
  }

  renderDependencyHover(usage, root, snippets) {
    const { packageName, imports } = usage;

    if (imports.length === 0) return null;

    const uniqueFiles = new Set();
    const binaryNames = new Set();

    for (let i = 0; i < imports.length; i++) {
      const _import = imports[i];
      uniqueFiles.add(toPosix(_import.filePath));

      if (_import.binaryName && _import.binaryName !== packageName) {
        binaryNames.add(_import.binaryName);
      }
    }

    const fileCount = uniqueFiles.size;
    const rootPrefix = `${root}/`;
    const packageNameMatch = new RegExp(`(?<=['"\`])${escapeRegExp(packageName)}(?=['"\`/])`, 'g');

    let header = `At least ${fileCount} file${fileCount > 1 ? 's' : ''} reference${fileCount > 1 ? '' : 's'} **${escapeMd(packageName)}**`;

    if (binaryNames.size > 0) header += ` (${[...binaryNames].join(', ')})`;
    const lines = [header];

    snippets.sort((a, b) => collator.compare(a.filePath, b.filePath));
    const snippetsByFile = new Map();

    for (let i = 0; i < snippets.length; i++) {
      const snippet = snippets[i];
      let group = snippetsByFile.get(snippet.filePath);

      if (!group) {
        group = [];
        snippetsByFile.set(snippet.filePath, group);
      }

      group.push(snippet);
    }

    let totalSnippetsShown = 0;

    for (const [filePath, fileSnippets] of snippetsByFile) {
      const relativePath = toRelativePosix(filePath, rootPrefix);
      const firstSnippet = fileSnippets[0];
      const uri = pathToFileURL(filePath).toString();
      const position = firstSnippet.line && firstSnippet.col ? `#${firstSnippet.line},${firstSnippet.col}` : '';
      lines.push(`[${escapeMd(relativePath)}](${uri}${position})`);

      if (totalSnippetsShown >= MAX_TOTAL_DEP_SNIPPETS) continue;

      const remainingBudget = MAX_TOTAL_DEP_SNIPPETS - totalSnippetsShown;
      const maxForThisFile = Math.min(MAX_DEP_SNIPPETS_PER_FILE, remainingBudget);
      const limitedSnippets = fileSnippets.slice(0, maxForThisFile);
      const snippetsOmittedInFile = fileSnippets.length - limitedSnippets.length;
      totalSnippetsShown += limitedSnippets.length;

      for (let i = 0; i < limitedSnippets.length; i++) {
        const snippet = limitedSnippets[i];

        if (!snippet.snippet) continue;
        const snippetPosition = snippet.line && snippet.col ? `#${snippet.line},${snippet.col}` : '';
        const linkText = formatHighlightedLinkText(snippet.snippet, packageNameMatch, packageName);
        const lineCode = String(snippet.line).padStart(4, '\u00A0');
        lines.push(`\`${lineCode}\`\u00A0\u00A0[${linkText}](${uri}${snippetPosition})`);
      }

      if (snippetsOmittedInFile > 0) {
        lines.push(`…and ${snippetsOmittedInFile} more`);
      }
    }

    return lines.join('\\\n');
  }

  getExportInlayHints(file, config, range, isShowContention) {
    const hints = [];

    if (!config.editor?.exports?.codelens?.enabled || !file.exports?.length) return hints;

    const seenLines = new Set();

    for (const _export of file.exports) {
      const size = _export.importLocations.length;
      const contentionDetails = isShowContention ? file.contention?.[_export.identifier] : undefined;

      if (size === 0 && !contentionDetails) continue;

      const line = Math.max(0, _export.line - 1);

      if (range && (line < range.start.line || line > range.end.line)) continue;

      if (seenLines.has(line)) continue;
      seenLines.add(line);

      const label = [];

      if (size > 0) {
        const firstLoc = _export.importLocations[0];
        label.push({
          value: `↻ ${size} import${size > 1 ? 's' : ''}`,
          location: createLocation(firstLoc.filePath, firstLoc.line, firstLoc.col),
        });
      }

      if (contentionDetails) {
        const firstSite = contentionDetails.sites?.[0];
        const kind = firstSite?.kind;
        const icon = CONTENTION_ICONS[kind] ?? CONTENTION_ICONS.contention;
        const kindLabel = kind === 'shadowed' ? 'shadowing' : (kind ?? 'contention');
        const targetFile = firstSite?.filePath ?? contentionDetails.conflict?.[0] ?? contentionDetails.branching?.[0];

        const labelPart = {
          value: `${label.length > 0 ? ' · ' : ''}${icon} ${kindLabel}`,
        };

        if (targetFile && path.isAbsolute(targetFile)) {
          labelPart.location = createLocation(targetFile, firstSite?.line, firstSite?.col);
        }

        label.push(labelPart);
      }

      hints.push({
        position: { line, character: END_OF_LINE_COL },
        label,
        paddingLeft: true,
      });
    }

    return hints;
  }

  getCycleInlayHints(file, config, range) {
    if (config.imports?.enabled === false || !file.cycles?.length || !file.internalImports?.length) {
      return [];
    }

    const hints = [];
    const seenLines = new Set();

    for (const _import of file.internalImports) {
      if (_import.importLine === undefined) continue;

      const line = Math.max(0, _import.importLine - 1);

      if (range && (line < range.start.line || line > range.end.line)) continue;

      if (seenLines.has(line)) continue;

      const targetPosix = toPosix(_import.filePath);

      if (!file.cycles.some(cycle => toPosix(cycle[1]) === targetPosix)) continue;

      seenLines.add(line);
      hints.push({
        position: { line, character: END_OF_LINE_COL },
        label: [{ value: '↻ circular', location: createLocation(_import.filePath) }],
        paddingLeft: true,
      });
    }

    return hints;
  }

  async handleInlayHints(params) {
    if (!this.session) return null;
    const config = await this.getConfig();

    const uri = params.textDocument.uri;

    if (!uri.startsWith('file:')) return null;

    const filePath = this.normalizeUriToFilePath(uri);

    if (path.basename(filePath) === 'package.json') return null;

    const isShowContention = config.exports?.contention?.enabled !== false;
    const file = this.getFileDescriptor(filePath, { isShowContention });

    if (!file || file === SESSION_LOADING) return null;

    const range = params.range;

    const hints = [
      ...this.getExportInlayHints(file, config, range, isShowContention),
      ...this.getCycleInlayHints(file, config, range),
    ];

    return hints.length > 0 ? hints : null;
  }

  detectPackageManager(startDir) {
    let dir = startDir;
    const root = path.parse(dir).root;

    while (dir !== root) {
      for (const [lockfile, packageManager] of PACKAGE_LOCKFILES) {
        if (existsSync(path.join(dir, lockfile))) return packageManager;
      }

      const packageJsonPath = path.join(dir, 'package.json');

      if (existsSync(packageJsonPath)) {
        try {
          const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
          const pmName = packageJson.packageManager?.split?.('@')[0];

          if (PACKAGE_MANAGERS.has(pmName)) return pmName;
        } catch {}
      }

      dir = path.dirname(dir);
    }

    return 'npm';
  }

  async handleCodeAction(params) {
    const actions = await super.handleCodeAction(params);

    for (const action of actions) {
      if (action.command?.command === 'knip.installDependency') {
        action.title = `Show command to ${action.title.replace(/^Install /, 'install ')}`;
      }
    }

    return actions;
  }

  handleExecuteCommand(params) {
    if (params.command !== 'knip.installDependency') return;
    const [rawPackageName, dependencyType, rawWorkspacePath] = params.arguments ?? [];
    const packageName = String(rawPackageName ?? '');
    const workspacePath = String(rawWorkspacePath ?? '');

    if (!PACKAGE_NAME_RE.test(packageName) || !existsSync(workspacePath)) return;

    const pm = this.detectPackageManager(workspacePath);
    const isDev = dependencyType === 'devDependencies';

    const commands = {
      npm: `npm install ${packageName}${isDev ? ' --save-dev' : ' --save'}`,
      pnpm: `pnpm add ${packageName}${isDev ? ' -D' : ''}`,
      yarn: `yarn add ${packageName}${isDev ? ' -D' : ''}`,
      bun: `bun add ${packageName}${isDev ? ' -d' : ''}`,
    };

    this.connection.sendNotification('window/showMessage', {
      type: MessageType.Info,
      message: `Run in ${workspacePath}:\n\n${commands[pm]}`,
    });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const transports = ['--stdio', '--socket', '--node-ipc', '--pipe'];

  if (!process.argv.some(arg => transports.includes(arg))) process.argv.push('--stdio');
  new ZedKnipServer();
}
