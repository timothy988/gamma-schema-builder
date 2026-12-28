const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../ui.js'), 'utf8')
  .replace('export default function ', 'function ').replace('export function ', 'function ');
const context = vm.createContext({});
vm.runInContext(source, context);
const node = id => ({ id, label: id });
const graph = { nodes: ['a','b','c','d'].map(node), edges: [], groups: [] };
const plain = value => JSON.parse(JSON.stringify(value));

test('connect several destinations without changing the source graph', () => {
  const result = context.connectSchemaNodes(graph, 'a', ['b','c','b','a','missing'], 'comprende');
  assert.equal(result.added, 2);
  assert.deepEqual(plain(result.graph.edges), [
    {from:'a',to:'b',label:'comprende'}, {from:'a',to:'c',label:'comprende'},
  ]);
  assert.equal(graph.edges.length, 0);
});
test('reject the visual root as a source', () => {
  assert.throws(() => context.connectSchemaNodes(graph, '__root__', ['b'], 'comprende'), /starting node/);
});
test('keep different relations, skip exact duplicates', () => {
  const first = context.connectSchemaNodes(graph, 'a', ['b'], 'comprende').graph;
  assert.equal(context.connectSchemaNodes(first, 'a', ['b'], ' COMPRENDE ').added, 0);
  const second = context.connectSchemaNodes(first, 'a', ['b'], 'delimita').graph;
  const layout = context.mindmapLayout(context.buildMindmapModel(second), new Set());
  assert.equal(layout.edges.filter(e=>e.from==='a').length + layout.crossEdges.length, 2);
});
test('include disconnected cycles in the visible map', () => {
  const input = {...graph, edges: [{from:'a',to:'b'}, {from:'c',to:'d'}, {from:'d',to:'c'}]};
  const layout = context.mindmapLayout(context.buildMindmapModel(input), new Set());
  assert.deepEqual(plain(layout.nodes.filter(n=>!n.synthetic).map(n=>n.id)).sort(), ['a','b','c','d']);
});
test('cycles from a newly added reverse link remain finite and visible', () => {
  const first = context.connectSchemaNodes(graph, 'a', ['b','c'], 'comprende').graph;
  const next = context.connectSchemaNodes(first, 'b', ['a'], 'rimanda a').graph;
  const layout = context.mindmapLayout(context.buildMindmapModel(next), new Set());
  assert.equal(layout.nodes.filter(n=>!n.synthetic).length, 4);
  assert.equal(layout.crossEdges.length + layout.edges.filter(e=>e.from!=='__root__').length, 3);
});
test('detach removes only the parent edge and keeps the branch', () => {
  const input = { nodes: ['a', 'b', 'c'].map(node), edges: [
    { from: 'a', to: 'b', label: 'contains' },
    { from: 'b', to: 'c', label: 'contains' },
  ], groups: [] };
  const result = context.detachSchemaNode(input, 'a', 'b');
  assert.equal(result.removed, 1);
  assert.deepEqual(plain(result.graph.nodes).map(item => item.id), ['a', 'b', 'c']);
  assert.deepEqual(plain(result.graph.edges), [{ from: 'b', to: 'c', label: 'contains' }]);
});
test('removing a relation keeps both endpoint nodes', () => {
  const input = { nodes: ['a', 'b'].map(node), edges: [{ from: 'a', to: 'b', label: 'links' }], groups: [] };
  const result = context.removeSchemaRelation(input, 0);
  assert.equal(result.nodes.length, 2);
  assert.equal(result.edges.length, 0);
});
