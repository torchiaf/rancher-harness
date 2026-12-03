import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { groupComponents, search, toImportPath, type StorybookIndex } from './storybook.ts';

const index = JSON.parse(fs.readFileSync(new URL('./test-fixtures/storybook-index.json', import.meta.url), 'utf8')) as StorybookIndex;

test('maps dashboard monorepo paths to extension import aliases', () => {
  assert.equal(toImportPath('@/pkg/rancher-components/src/components/Banner/Banner.vue'), '@components/Banner/Banner.vue');
  assert.equal(toImportPath('@/shell/components/form/Select.vue'), '@shell/components/form/Select.vue');
  assert.equal(toImportPath('@components/RcButton'), '@components/RcButton');
});

test('groups stories per component, drops Example stories and ranks exact name matches first', () => {
  const components = groupComponents(index, 'https://sb');

  assert.ok(!components.some((c) => c.category === 'Example'));
  const [first, ...rest] = search(components, ['RcButton']);

  assert.equal(first.name, 'RcButton');
  assert.equal(first.docs, 'https://sb/?path=/docs/stories-components-rcbutton--docs');
  assert.ok(first.stories.length > 0);
  assert.ok(rest.every((c) => c.score < first.score));
  assert.equal(search(components, ['nope-nothing']).length, 0);
});
