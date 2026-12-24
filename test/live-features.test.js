import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { startServer } from './lsp.test-utils.js';

const packageJson = `${JSON.stringify({ name: 'fixture', private: true, type: 'module' }, null, 2)}\n`;
const knipJson = `${JSON.stringify({ entry: ['src/index.ts'], project: ['src/**/*.ts'] }, null, 2)}\n`;

async function startFixture(files) {
  const server = await startServer({
    files,
    initializationOptions: { cwd: '.', config: { deferSession: true } },
    waitForGraph: false,
  });

  const built = server.client.waitForNotification('knip.moduleGraphBuilt');
  await server.client.request('knip.start');
  await built;

  return server;
}

describe('live quick-fix diagnostics', () => {
  const libSource = [
    'export enum Color {',
    '  Red,',
    '  Green,',
    '  Blue,',
    '  One,',
    '  Two,',
    '}',
    '',
    'export namespace Space {',
    '  export const used = 1;',
    '  export const unused = 2;',
    '  export const unused2 = 3;',
    '}',
    '',
  ].join('\n');

  let server;
  let uri;

  before(async () => {
    server = await startFixture({
      'package.json': packageJson,
      'knip.json': knipJson,
      'src/lib.ts': libSource,
      'src/index.ts': "import { Color, Space } from './lib.ts';\nconsole.log(Color.Red, Space.used);\n",
    });
    uri = pathToFileURL(path.join(server.projectDir, 'src/lib.ts')).href;
  });

  after(async () => {
    await server.close();
  });

  test('publishes enum and namespace member diagnostics with parent symbols', () => {
    const messages = (server.client.diagnostics.get(uri) ?? []).map(diagnostic => diagnostic.message);
    assert.ok(messages.includes('Unused exported enum member: Green (Color)'));
    assert.ok(messages.includes('Unused exported enum member: Two (Color)'));
    assert.ok(messages.includes('Unused exported namespace member: unused (Space)'));
    assert.ok(messages.includes('Unused exported namespace member: unused2 (Space)'));
  });

  test('filters diagnostics after live quick-fix edits without hiding sibling findings', async () => {
    const opened = server.client.waitForDiagnostics(uri);
    server.client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'typescript', version: 1, text: libSource },
    });
    const initial = await opened;
    assert.ok(initial.diagnostics.some(diagnostic => diagnostic.message.includes('Green')));

    const fixedSource = libSource
      .replace('  Green,', '  /** @internal */\n  Green,')
      .replace('  export const unused = 2;', '  const unused = 2;');

    const updated = server.client.waitForDiagnostics(uri);
    server.client.notify('textDocument/didChange', {
      textDocument: { uri, version: 2 },
      contentChanges: [{ text: fixedSource }],
    });
    const next = await updated;
    const messages = next.diagnostics.map(diagnostic => diagnostic.message);
    assert.ok(!messages.includes('Unused exported enum member: Green (Color)'));
    assert.ok(messages.includes('Unused exported enum member: Blue (Color)'));
    assert.ok(!messages.includes('Unused exported namespace member: unused (Space)'));
    assert.ok(messages.includes('Unused exported namespace member: unused2 (Space)'));
  });
});

describe('dependency hover', () => {
  let server;

  const compactPackageJson = JSON.stringify({
    name: 'fixture',
    private: true,
    type: 'module',
    dependencies: { kleur: '^4.1.5' },
  });

  const entrySource = "import kleur from 'kleur';\nconsole.log(kleur);\n";

  before(async () => {
    server = await startFixture({
      'package.json': compactPackageJson,
      'knip.json': knipJson,
      'src/index.ts': entrySource,
    });
  });

  after(async () => {
    await server.close();
  });

  test('finds dependency keys in a compact one-line package.json', async () => {
    const uri = pathToFileURL(path.join(server.projectDir, 'package.json')).href;

    const hover = await server.client.request('textDocument/hover', {
      textDocument: { uri },
      position: { line: 0, character: compactPackageJson.indexOf('"kleur"') + 2 },
    });

    assert.ok(hover);
    assert.match(hover.contents.value, /At least 1 file references \*\*kleur\*\*/);
    assert.match(hover.contents.value, /src\/index\.ts/);
  });
});
