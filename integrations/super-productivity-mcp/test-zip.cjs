'use strict';

// Проверка содержимого ZIP кодом установленного выпуска SP. Приложение не запускается.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const upstream = require('./test-upstream.cjs');
const commit = upstream.revision;
const ts = upstream.dependency('typescript');
const fflate = upstream.dependency('fflate');
const modules = { fflate, '../../../environments/environment': { environment: { version: '20.4.0' } } };

function native(file) {
  const text = upstream.read('plugins/' + file + '.ts');
  const { outputText } = ts.transpileModule(text, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, TextDecoder, Uint8Array,
    require(id) {
      if (!Object.hasOwn(modules, id)) throw Error('Нет тестовой зависимости ' + id);
      return modules[id];
    },
  });
  return exports;
}

async function check(file) {
  const zip = fs.readFileSync(file);
  const limits = modules['../plugin.const'] = native('plugin.const');
  modules['./community-plugin.util'] = native('util/community-plugin.util');
  const { readZipManifest } = native('util/read-zip-manifest.util');
  const manifest = await readZipManifest(new Blob([zip]));
  assert.equal(manifest?.id, 'sp-mcp-bridge');
  assert.equal(manifest.iFrame, true);
  assert.equal(manifest.minSupVersion, '20.4.0');
  // Эти необязательные ветви не объявлены в манифесте Bridge.
  for (const key of ['allowedHosts', 'i18n', 'dataSharing']) assert.ok(!(key in manifest));
  modules['../../core/locale.constants'] = {};
  modules['./plugin-data-sharing.util'] = {};
  const { validatePluginManifest } = native('util/validate-manifest.util');
  const validation = validatePluginManifest(manifest);
  assert.ok(validation.isValid, validation.errors.join('; '));
  assert.equal(validatePluginManifest(manifest, '20.3.2').isValid, false);
  const content = fflate.unzipSync(zip);
  for (const name of ['LICENSE.txt', 'LICENSE-SP.txt']) assert.ok(content[name]?.length > 0, name);
  assert.deepEqual(JSON.parse(JSON.stringify(manifest)), JSON.parse(Buffer.from(content['manifest.json'])));
  assert.ok(zip.length <= limits.MAX_PLUGIN_ZIP_SIZE);
  for (const [name, limit] of [
    ['plugin.js', limits.MAX_PLUGIN_CODE_SIZE], ['manifest.json', limits.MAX_PLUGIN_MANIFEST_SIZE],
    [manifest.icon, limits.MAX_PLUGIN_MANIFEST_SIZE], ['index.html', limits.MAX_PLUGIN_INDEX_HTML_SIZE],
  ]) assert.ok(content[name]?.length > 0 && content[name].length <= limit, name);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  new vm.Script(decoder.decode(content['plugin.js']), { filename: 'plugin.js' });
  const html = decoder.decode(content['index.html']);
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  assert.equal(inline.length, 1);
  new vm.Script(inline[0][1], { filename: 'index.html#script' });
  console.log(JSON.stringify({ commit, version: manifest.version, nativeManifest: validation,
    nativeZipManifest: true, checkedSizeLimits: true, inlineScriptsParsed: inline.length }));
}

check(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1; });
