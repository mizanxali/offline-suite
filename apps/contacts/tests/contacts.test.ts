// In-memory fixture tests (createTestWorkspace). The fixture has no
// networking, conflict resolution or real persistence; see sync.test.ts for
// real SDK replicas.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestWorkspace } from '@suite/workspace/testing';
import type { Integration } from '@suite/contracts';
import {
  cleanDraft,
  createContact,
  deleteForever,
  emptyDraft,
  listContacts,
  mergeText,
  newEntry,
  readContact,
  rebaseDraft,
  saveContact,
  setAvatar,
  setStarred,
  setTrashed,
  toDraft,
  validateDraft,
  type Draft,
} from '../shared/contacts';
import {
  contactsForAddress,
  disambiguate,
  isContactSelected,
  listContactChoices,
  publishSelection,
  readContactChoice,
  resolveSelection,
  selectionFor,
} from '../shared/export';
import { contactDoc, filterContacts, initials, parseContact } from '../shared/schema';
import { cardFor, encodeCard, parseCardMessage, receivedFrom, saveReceived } from '../shared/share';

const A1 = 'off1qyvkrjmp84w2ghw6e2w8n36s7u8h2akseyakur2j';
const A2 = 'off1q9e0e5ryrku72xzf92k93d5qu6zludpc5qucw7wk';
const A3 = 'off1qxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';

async function fixture() {
  const w = await createTestWorkspace();
  const space = w.snapshot().space!;
  return { w, space, data: w.data };
}
const draft = (d: Partial<Draft>): Draft => ({ ...emptyDraft(), ...d });

test('a card is its own versioned document with one key per field', async () => {
  const { w, space, data } = await fixture();
  const doc = await createContact(
    data,
    space,
    draft({
      given: ' Ada ',
      family: 'Lovelace',
      notes: 'Met at the 🧮 meetup',
      phone: [newEntry('mobile', '+44 20 7946 0000')],
      email: [newEntry('work', 'ada@example.org')],
      peer: [newEntry('iPhone', A1)],
    }),
    'ada',
  );
  assert.equal(doc, 'contacts.card.ada');
  assert.equal(doc, contactDoc('ada'));
  assert.deepEqual(await data.mapGet(space, doc, 'meta', 'v'), { kind: 'int', value: 1 });
  assert.deepEqual(await data.mapGet(space, doc, 'fields', 'given'), { kind: 'text', value: 'Ada' });
  assert.deepEqual(await data.mapGet(space, doc, 'fields', 'family'), { kind: 'text', value: 'Lovelace' });
  assert.equal(await data.textValue(space, doc, 'notes'), 'Met at the 🧮 meetup');
  const json = (await data.docJson(space, doc)) as Record<string, Record<string, unknown>>;
  const [phoneId] = Object.keys(json.phone_value);
  assert.equal(json.phone_value[phoneId], '+44 20 7946 0000');
  assert.equal(json.phone_label[phoneId], 'mobile');
  assert.equal(typeof json.phone_order[phoneId], 'string');
  const c = (await readContact(data, space, doc))!;
  assert.equal(c.displayName, 'Ada Lovelace');
  assert.equal(c.version, 1);
  assert.deepEqual(c.peer.map((e) => [e.label, e.value]), [['iPhone', A1]]);
  assert.equal(initials(c.displayName), 'AL');
  await w.close();
});

test('saving writes only the fields that changed from the base', async () => {
  const { w, space, data } = await fixture();
  const doc = await createContact(data, space, draft({ given: 'Sam', phone: [newEntry('mobile', '555 0100')] }));
  const base = toDraft((await readContact(data, space, doc))!);
  const writes: string[] = [];
  const mapSet = data.mapSet;
  data.mapSet = async (s, d, c, k, v) => {
    writes.push(`${c}.${k}`);
    return mapSet(s, d, c, k, v);
  };
  assert.equal(await saveContact(data, space, doc, base, base), 0);
  assert.deepEqual(writes, []);
  const next = { ...base, phone: [{ ...base.phone[0], value: '555 0199' }] };
  assert.equal(await saveContact(data, space, doc, base, next), 1);
  assert.deepEqual(writes, [`phone_value.${base.phone[0].id}`, 'meta.edited']);
  data.mapSet = mapSet;
  const c = (await readContact(data, space, doc))!;
  assert.equal(c.given, 'Sam');
  assert.equal(c.phone[0].value, '555 0199');
  await w.close();
});

test('entries keep their order; removal is a tombstone', async () => {
  const { w, space, data } = await fixture();
  const doc = await createContact(
    data,
    space,
    draft({ given: 'Lin', email: [newEntry('home', 'a@x.org'), newEntry('work', 'b@x.org')] }),
  );
  let c = (await readContact(data, space, doc))!;
  let base = toDraft(c);
  await saveContact(data, space, doc, base, { ...base, email: [...base.email, newEntry('other', 'c@x.org')] });
  c = (await readContact(data, space, doc))!;
  assert.deepEqual(c.email.map((e) => e.value), ['a@x.org', 'b@x.org', 'c@x.org']);
  base = toDraft(c);
  const gone = base.email[1].id;
  await saveContact(data, space, doc, base, { ...base, email: base.email.filter((e) => e.id !== gone) });
  c = (await readContact(data, space, doc))!;
  assert.deepEqual(c.email.map((e) => e.value), ['a@x.org', 'c@x.org']);
  assert.deepEqual(await data.mapGet(space, doc, 'email_removed', gone), { kind: 'bool', value: true });
  // A blanked entry counts as removed.
  base = toDraft(c);
  await saveContact(data, space, doc, base, { ...base, email: [{ ...base.email[0], value: '  ' }, base.email[1]] });
  assert.deepEqual((await readContact(data, space, doc))!.email.map((e) => e.value), ['c@x.org']);
  await w.close();
});

test('validation explains each problem and cleaning trims', () => {
  assert.deepEqual(validateDraft(emptyDraft()), { card: 'Add a name, phone number, email or device address.' });
  const bad = draft({
    given: 'X',
    phone: [newEntry('', '12'), newEntry('', '555 1234'), newEntry('', '(555) 12-34')],
    email: [newEntry('', 'nope')],
    peer: [newEntry('', 'hello'), newEntry('', ' ' + A1.toUpperCase() + ' ')],
  });
  const p = validateDraft(bad);
  assert.match(p[`phone.${bad.phone[0].id}`], /three digits/);
  assert.equal(p[`phone.${bad.phone[1].id}`], undefined);
  assert.match(p[`phone.${bad.phone[2].id}`], /Already/);
  assert.match(p[`email.${bad.email[0].id}`], /name@example/);
  assert.match(p[`peer.${bad.peer[0].id}`], /off1/);
  assert.equal(p[`peer.${bad.peer[1].id}`], undefined);
  assert.equal(cleanDraft(bad).peer[1].value, A1);
  assert.equal(cleanDraft(draft({ given: '  Mary   Ann  ' })).given, 'Mary Ann');
});

test('an open editor follows other devices and keeps the user’s own changes', () => {
  const base = draft({
    given: 'Alex',
    family: 'Kim',
    notes: 'Likes tea',
    phone: [{ id: 'p1', label: 'mobile', value: '111' }],
    email: [{ id: 'e1', label: 'work', value: 'a@x.org' }],
  });
  // The user changed the number and the notes.
  const mine = { ...base, phone: [{ id: 'p1', label: 'mobile', value: '222' }], notes: 'Likes green tea' };
  // Another device changed the name, the notes and removed the email, then added one.
  const theirs = {
    ...base,
    given: 'Alexandra',
    notes: 'Likes tea. Call after 6',
    email: [{ id: 'e2', label: 'home', value: 'alex@home.org' }],
  };
  const { draft: merged, conflicts } = rebaseDraft(base, mine, theirs);
  assert.equal(merged.given, 'Alexandra');
  assert.equal(merged.phone[0].value, '222');
  assert.equal(merged.notes, 'Likes green tea. Call after 6');
  assert.deepEqual(merged.email.map((e) => e.value), ['alex@home.org']);
  assert.deepEqual(conflicts, []);
  // Both changed the same field: the user's value stays and is reported.
  const clash = rebaseDraft(base, { ...base, given: 'Al' }, { ...base, given: 'Lex' });
  assert.equal(clash.draft.given, 'Al');
  assert.deepEqual(clash.conflicts, ['given']);
  // An entry removed elsewhere while being edited here comes back as a new entry.
  const revived = rebaseDraft(base, mine, { ...base, phone: [] });
  assert.equal(revived.draft.phone.length, 1);
  assert.notEqual(revived.draft.phone[0].id, 'p1');
  assert.deepEqual(revived.conflicts, ['phone']);
  assert.equal(mergeText('ab', 'aXb', 'abY'), 'aXbY');
});

test('saving a stale editor merges notes with a change that arrived meanwhile', async () => {
  const { w, space, data } = await fixture();
  const doc = await createContact(data, space, draft({ given: 'Noor', notes: 'Birthday in May' }));
  const base = toDraft((await readContact(data, space, doc))!);
  // Another device appends while the editor still shows the old notes.
  await data.textInsert(space, doc, 'notes', 15, ', likes lilies');
  await saveContact(data, space, doc, base, { ...base, notes: 'Birthday 3 May' });
  assert.equal((await readContact(data, space, doc))!.notes, 'Birthday 3 May, likes lilies');
  await w.close();
});

test('search, views, star and trash', async () => {
  const { w, space, data } = await fixture();
  const a = await createContact(data, space, draft({ given: 'Zoë', family: 'Ng', phone: [newEntry('', '+1 (415) 555-0142')] }));
  const b = await createContact(data, space, draft({ company: 'Acme Hardware', email: [newEntry('', 'shop@acme.test')] }));
  await createContact(data, space, draft({ given: 'ana', family: 'Ortiz' }));
  await setStarred(data, space, b, true);
  let all = await listContacts(data, space);
  assert.deepEqual(filterContacts(all, 'all').map((c) => c.displayName), ['Acme Hardware', 'ana Ortiz', 'Zoë Ng']);
  assert.deepEqual(filterContacts(all, 'all', '4155550142').map((c) => c.doc), [a]);
  assert.deepEqual(filterContacts(all, 'all', '555 0142').map((c) => c.doc), [a]);
  assert.deepEqual(filterContacts(all, 'all', 'acme shop').map((c) => c.doc), [b]);
  assert.deepEqual(filterContacts(all, 'starred').map((c) => c.doc), [b]);
  await setTrashed(data, space, a, true);
  all = await listContacts(data, space);
  assert.deepEqual(filterContacts(all, 'trash').map((c) => c.doc), [a]);
  assert.equal(filterContacts(all, 'all', 'zoë').length, 0);
  await deleteForever(data, space, a);
  assert.equal((await listContacts(data, space)).length, 2);
  await w.close();
});

test('picker: two contacts with the same name are told apart and chosen by ID', async () => {
  const { w, space, data } = await fixture();
  await createContact(data, space, draft({ given: 'Alex', family: 'Kim', company: 'Acme', peer: [newEntry('Mac', A1)] }), 'alex-acme');
  await createContact(
    data,
    space,
    draft({ given: 'Alex', family: 'Kim', email: [newEntry('', 'alex@kim.family')], peer: [newEntry('iPhone', A2), newEntry('Mac', A3)] }),
    'alex-home',
  );
  await createContact(data, space, draft({ given: 'Bo', phone: [newEntry('', '555 1234')] }), 'bo');
  const all = await listContactChoices(data, space);
  assert.deepEqual(all.map((c) => [c.displayName, c.detail]), [
    ['Alex Kim', 'Acme'],
    ['Alex Kim', 'alex@kim.family'],
    ['Bo', '555 1234'],
  ]);
  const reachable = await listContactChoices(data, space, { requireAddress: true });
  assert.deepEqual(reachable.map((c) => c.id), ['alex-acme', 'alex-home']);
  const events: Integration[] = [];
  const off = w.onIntegration((e) => events.push(e));
  const second = reachable[1];
  const picked = publishSelection(w, second, second.addresses[1].id);
  off();
  assert.deepEqual(picked, { v: 1, type: 'contacts.selected', id: 'alex-home', displayName: 'Alex Kim', address: A3 });
  assert.deepEqual(events, [picked]);
  assert(isContactSelected(events[0]));
  assert.equal(selectionFor(all[2]), null);
  assert.deepEqual(selectionFor(all[0])?.address, A1);
  // A later rename shows through the stored ID.
  const doc = contactDoc('alex-home');
  const base = toDraft((await readContact(data, space, doc))!);
  await saveContact(data, space, doc, base, { ...base, given: 'Alexander' });
  const resolved = (await resolveSelection(data, space, 'alex-home', A3))!;
  assert.equal(resolved.event.displayName, 'Alexander Kim');
  assert.equal(resolved.addressOnCard, true);
  assert.equal((await readContactChoice(data, space, 'alex-acme'))!.displayName, 'Alex Kim');
  assert.deepEqual((await contactsForAddress(data, space, A1)).map((c) => c.id), ['alex-acme']);
  await setTrashed(data, space, doc, true);
  assert.equal(await resolveSelection(data, space, 'alex-home', A3), null);
  await w.close();
});

test('identical twins get a device address or card number to tell them apart', () => {
  const twin = (id: string, address?: string) => ({
    id,
    doc: contactDoc(id),
    displayName: 'Sam Lee',
    detail: '',
    addresses: address ? [{ id: 'a', label: '', address }] : [],
    emails: [],
    phones: [],
    starred: false,
    avatar: null,
  });
  const out = disambiguate([twin('sam-1', A1), twin('sam-2')]);
  assert.equal(out[0].detail, 'device off1qyvk…kur2j');
  assert.equal(out[1].detail, 'card am-2');
  assert.notEqual(out[0].detail, out[1].detail);
});

test('readers create no empty copies and odd data parses safely', async () => {
  const { w, space, data } = await fixture();
  assert.equal(await readContact(data, space, 'contacts.card.missing'), null);
  assert.equal(await readContactChoice(data, space, 'missing'), null);
  assert.equal(await readContactChoice(data, space, '../bad'), null);
  assert.deepEqual(await listContactChoices(data, space), []);
  assert.deepEqual(await data.listDocs(space), []);
  const odd = parseContact('contacts.card.x1', {
    meta: { v: 7, avatar: '{"hash":"nope"}', starred: 'yes' },
    fields: { given: 42 },
    phone_value: { a: '123', b: 5 },
    phone_order: { a: 'bad key!' },
    email_value: { c: 'x@y.z' },
    email_removed: { c: true },
  })!;
  assert.equal(odd.version, 7);
  assert.equal(odd.avatar, null);
  assert.equal(odd.starred, false);
  assert.equal(odd.given, '');
  assert.deepEqual(odd.phone.map((e) => e.value), ['123']);
  assert.deepEqual(odd.email, []);
  assert.equal(odd.displayName, '123');
  assert.equal(parseContact('keep.note.x', {}), null);
  await w.close();
});

test('avatar reference is one value and the bytes stay in files', async () => {
  const { w, space, data } = await fixture();
  const doc = await createContact(data, space, draft({ given: 'Pic' }));
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]);
  const { hash, size, holder } = await w.files.put(bytes);
  await setAvatar(data, space, doc, { hash, size, holder, mime: 'image/jpeg' });
  const c = (await readContact(data, space, doc))!;
  assert.deepEqual(c.avatar, { hash, size, holder, mime: 'image/jpeg' });
  assert.deepEqual(await w.files.read(hash), bytes);
  await setAvatar(data, space, doc, null);
  assert.equal((await readContact(data, space, doc))!.avatar, null);
  await w.close();
});

test('a shared card carries only what the user chose, never notes or avatar', async () => {
  const { w, space, data } = await fixture();
  const doc = await createContact(
    data,
    space,
    draft({ given: 'Ivy', notes: 'private', phone: [newEntry('mobile', '555 9876')], peer: [newEntry('Mac', A1)] }),
  );
  const c = (await readContact(data, space, doc))!;
  const card = cardFor(c, { phone: false, email: true, peer: true });
  const content = encodeCard(card, 'share-1');
  assert(!content.includes('private'));
  assert(!content.includes('555 9876'));
  const m = parseCardMessage(content)!;
  assert.equal(m.card.given, 'Ivy');
  assert.deepEqual(m.card.peer, [{ label: 'Mac', value: A1 }]);
  for (const bad of [
    'not json',
    JSON.stringify({ v: 2, app: 'contacts', type: 'contacts.card', id: 'abc1', card: { given: 'x' } }),
    JSON.stringify({ v: 1, app: 'chat', type: 'contacts.card', id: 'abc1', card: { given: 'x' } }),
    JSON.stringify({ v: 1, app: 'contacts', type: 'contacts.card', id: 'abc1', card: {} }),
    JSON.stringify({ v: 1, app: 'contacts', type: 'contacts.card', id: 'abc1', card: { given: 'x', peer: [{ value: 'bogus' }] } }),
    JSON.stringify({ v: 1, app: 'contacts', type: 'contacts.card', id: 'abc1', card: { given: 'x'.repeat(300) } }),
  ])
    assert.equal(parseCardMessage(bad), null, bad);
  const r = receivedFrom({ type: 'message_received', sender: A2, message_id: 'm1', content, timestamp: 5 })!;
  assert.equal(r.from, A2);
  assert.equal(receivedFrom({ type: 'message_received', sender: A2, content: '{"chat":1}' }), null);
  const first = await saveReceived(data, space, r);
  const again = await saveReceived(data, space, r);
  assert.equal(first, again);
  const saved = (await listContacts(data, space)).filter((x) => x.doc === first);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].notes, '');
  await w.close();
});
