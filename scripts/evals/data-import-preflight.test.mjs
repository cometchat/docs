import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Docs-side structural preflight. The source-side PHP differential eval
// executes the real importer validators and validates the exact JSON mirror.
const spec = JSON.parse(readFileSync(new URL('../../data-import-apis.json', import.meta.url), 'utf8'));
const ids = { messages: 'muid', users: 'uid', groups: 'guid', members: 'memberId' };
const schema = (name) => spec.paths[`/data_import/${name}`].post.requestBody.content['application/json'].schema;

function noDefaults(value, path = '') {
  if (!value || typeof value !== 'object') return;
  assert.ok(!Object.hasOwn(value, 'default'), `Unexpected schema default at ${path}; Mintlify can promote it into a map record`);
  for (const [name, child] of Object.entries(value)) noDefaults(child, `${path}/${name}`);
}

for (const [name, id] of Object.entries(ids)) {
  test(`${name}: ID-keyed example, no phantom defaults and configurable cap`, () => {
    const root = schema(name);
    assert.deepEqual(root.required, [name]);
    const wrapper = root.properties[name];
    assert.equal(wrapper.type, 'object');
    assert.equal(wrapper.minProperties, 1);
    assert.ok(wrapper.additionalProperties.required.includes(id));
    assert.equal(wrapper.properties, undefined);
    assert.match(wrapper.description, /default maximum is 50 records per request; the configured limit may vary/i);
    assert.ok(Object.keys(root.example[name]).length > 0);
    for (const [key, entry] of Object.entries(root.example[name])) assert.equal(key, entry[id]);
    noDefaults(root.properties);
  });
}

test('messages: category and type branches are disjoint and content constraints are present', () => {
  const variants = schema('messages').properties.messages.additionalProperties.oneOf.map((v) => v.properties);
  const find = (category, type) => {
    const eligible = variants.filter((v) => v.category.enum.includes(category) && (!v.type || v.type.enum.includes(type)));
    assert.equal(eligible.length, 1, `${category}/${type}`);
    return eligible[0];
  };
  assert.ok(find('message', 'text').data.required.includes('text'));
  assert.ok(find('message', 'text').data.properties.text.pattern);
  for (const type of ['image', 'file', 'audio', 'video']) {
    const media = find('message', type).data;
    assert.ok(media.required.includes('attachments'));
    assert.equal(media.properties.attachments.minItems, 1);
    assert.deepEqual(new Set(media.properties.attachments.items.required), new Set(['name', 'extension', 'mimeType', 'url']));
  }
  for (const [type, fields] of [['form', ['title', 'formFields', 'submitElement']], ['card', ['text', 'cardActions']], ['scheduler', ['timezoneCode', 'scheduleElement']]]) {
    const variant = find('interactive', type).data;
    assert.ok(variant.required.includes('interactiveData'));
    assert.deepEqual(new Set(variant.properties.interactiveData.required), new Set(fields));
  }
  const formFields = find('interactive', 'form').data.properties.interactiveData.properties.formFields.items.properties;
  assert.deepEqual(new Set(formFields.mode.enum), new Set(['dateTime', 'date', 'time']));
  for (const key of ['mode', 'from', 'to', 'timezoneCode', 'dateTimeFormat']) assert.equal(formFields[key].type, 'string');
  const formItem = find('interactive', 'form').data.properties.interactiveData.properties.formFields.items;
  const branch = (...types) => {
    const matches = formItem.anyOf.filter(v => JSON.stringify(v.properties?.elementType?.enum) === JSON.stringify(types));
    assert.equal(matches.length, 1, 'Missing or duplicate form field variant');
    return matches[0];
  };
  const other = formItem.anyOf.find(v => v.not);
  const date = branch('dateTime');
  const label = branch('label');
  const choice = branch('checkbox', 'dropdown', 'radio');
  assert.deepEqual(new Set(other.not.properties.elementType.enum), new Set(['dateTime', 'label', 'checkbox', 'dropdown', 'radio']));
  assert.deepEqual(date.properties.elementType.enum, ['dateTime']);
  assert.deepEqual(new Set(date.required), new Set(['label', 'mode', 'timezoneCode', 'dateTimeFormat']));
  assert.equal(formFields.label.type, 'string');
  assert.ok(!formItem.required.includes('mode'), 'Non-date fields must not require a mode');
  assert.deepEqual(label.properties.elementType.enum, ['label']);
  assert.deepEqual(label.required, ['text']);
  assert.equal(label.properties.text.type, 'string');
  assert.deepEqual(new Set(choice.properties.elementType.enum), new Set(['checkbox', 'dropdown', 'radio']));
  assert.deepEqual(choice.required, ['options']);
  assert.equal(choice.properties.options.minItems, 2);
  const cancel = find('interactive', 'form').data.properties.interactiveData.properties.cancelElement;
  const title = cancel.properties.title.anyOf;
  const style = cancel.properties.style.anyOf;
  assert.ok(title.find(v => v.type === 'string').pattern);
  assert.ok(title.some(v => v.type === 'boolean') && style.some(v => v.type === 'boolean'));
  assert.deepEqual(style.find(v => v.type === 'integer').enum, [0,1]);
  assert.deepEqual(new Set(style.find(v => v.type === 'string').enum), new Set(['primary', 'danger', 'transparent','0','1']));
  assert.deepEqual(cancel.properties.elementType.enum, ['button']);
  assert.equal(cancel.properties.enabled.type, 'boolean');
  assert.ok(date.properties.label.pattern && date.properties.dateTimeFormat.pattern);
  assert.equal(date.properties.defaultValue.type, 'string');
  assert.ok(find('interactive','form').data.properties.interactiveData.properties.title.pattern);
  assert.deepEqual(find('interactive','card').data.properties.interactiveData.not.anyOf.map(v => v.required[0]), ['submitElement','cancelElement']);
  const scheduler = find('interactive', 'scheduler').data.properties.interactiveData;
  assert.equal(scheduler.properties.availability.type, 'object');
  assert.equal(scheduler.properties.availability.minProperties, 1);
  assert.equal(scheduler.properties.availability.additionalProperties.minItems, 1);
  const fromPattern = new RegExp(scheduler.properties.availability.additionalProperties.items.properties.from.pattern);
  assert.ok(fromPattern.test('2359') && fromPattern.test('0000'));
  assert.ok(!fromPattern.test('0965') && !fromPattern.test('2400'));
  assert.ok(!scheduler.required.includes('dateRangeStart') && !scheduler.required.includes('dateRangeEnd'));
  assert.ok(find('custom', 'location').data.anyOf.length === 2);
  assert.ok(find('agentic', 'assistant'));
  assert.ok(find('card', 'example-card').data.required.includes('card'));
});

test('user constraints and overview label the batch limit as configurable', () => {
  const users = readFileSync(new URL('../../rest-api/data-import-apis/users/import-users.mdx', import.meta.url), 'utf8');
  const overview = readFileSync(new URL('../../rest-api/data-import.mdx', import.meta.url), 'utf8');
  assert.match(users, /Entities per request\s*\|\s*50 \(default\)\s*\|[^\n]*configurable/i);
  assert.match(overview, /default maximum is \*\*50 records per request\*\*[^\n]*configured limit may vary/i);
});

test('members: import order is visible on the operation page and schema', () => {
  const page = readFileSync(new URL('../../rest-api/data-import-apis/groups/import-group-members.mdx', import.meta.url), 'utf8');
  assert.match(page, /import the corresponding .*users.* and .*groups/i);
  assert.match(schema('members').properties.members.description, /Import the corresponding users and groups before running this example/i);
});
