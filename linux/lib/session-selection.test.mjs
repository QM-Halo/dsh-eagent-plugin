import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../../bundles/dsh-eagent-ui/client.js', import.meta.url), 'utf8');
let plugin;
vm.runInNewContext(source, { window: { __ModuleLoader__: { load: definition => { plugin = definition.factory(() => ({})); } } } });
const context = (byId, selected) => ({ sessions: { list: { getSnapshot: () => ({ byId }) } }, uiWorkspace: { selection: { getSnapshot: () => ({ sessionId: selected }) } } });

test('task panel selects the explicitly displayed known DSH conversation', () => {
  assert.equal(typeof plugin.selectedAgentId, 'function');
  assert.equal(plugin.selectedAgentId(context({ first: { id: 'first' }, second: { id: 'second' } }, 'second')), 'second');
});

test('modern main-view ownership binds the task when selection is not exposed', () => {
  assert.equal(typeof plugin.selectedAgentId, 'function');
  assert.equal(plugin.selectedAgentId(context({ first: { id: 'first' }, second: { id: 'second', retainedBy: { mainView: 1 } } })), 'second');
});

test('multiple conversations with no selected view are not guessed', () => {
  assert.equal(typeof plugin.selectedAgentId, 'function');
  assert.equal(plugin.selectedAgentId(context({ first: { id: 'first' }, second: { id: 'second' } })), '');
});

test('a stale selection never falls back to a different open conversation', () => {
  assert.equal(typeof plugin.selectedAgentId, 'function');
  assert.equal(plugin.selectedAgentId(context({ first: { id: 'first', retainedBy: { mainView: 1 } } }, 'deleted')), '');
});
