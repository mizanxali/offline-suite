import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Image,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  ChevronLeft,
  ContactRound,
  Inbox,
  Mail,
  Phone,
  Plus,
  Smartphone,
  Star,
  X,
} from 'lucide-react-native';
import type { AppProps, Workspace } from '@suite/workspace';
import { palette as p, useWorkspace } from '@suite/ui';
import {
  createContact,
  deleteForever,
  newEntry,
  saveContact,
  setStarred,
  setTrashed,
  type Draft,
} from '../shared/contacts';
import { choiceFromContact, publishSelection, type ContactSelected } from '../shared/export';
import {
  KINDS,
  defaultLabels,
  filterContacts,
  initials,
  isPeerAddress,
  kindNames,
  shortAddress,
  tint,
  type Contact,
  type Kind,
  type View as ContactView,
} from '../shared/schema';
import { cardFor, saveReceived, type Include, type Received } from '../shared/share';
import { syncLabel, useAvatar, useContacts, useDraft, type Book } from '../shared/useContacts';
import ContactPicker from './ContactPicker';
import { deviceNoun } from '@suite/ui/native';

const ACCENT = '#6356c1';

export default function ContactsPhone({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <View style={s.page}>
        <View style={[s.panel, { margin: 18 }]}>
          <Text style={s.head}>Link this {deviceNoun} first</Text>
          <Text style={s.muted}>
            Contacts live in the workspace you share with your Mac. Open Devices and scan the Mac’s
            link code, then come back.
          </Text>
          <Btn text="Back" press={onClose} />
        </View>
      </View>
    );
  return <Address key={state.space} w={workspace} space={state.space} />;
}

function Btn({
  text,
  press,
  disabled,
  quiet,
  danger,
  children,
  label,
}: {
  text?: string;
  press: () => void;
  disabled?: boolean;
  quiet?: boolean;
  danger?: boolean;
  children?: React.ReactNode;
  label?: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label ?? text}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={press}
      hitSlop={6}
      style={({ pressed }) => [quiet ? s.quiet : s.button, { opacity: disabled ? 0.45 : pressed ? 0.7 : 1 }]}
    >
      {children}
      {text !== undefined && (
        <Text style={quiet ? [s.quietText, danger && { color: '#a1281d' }] : s.buttonText}>{text}</Text>
      )}
    </Pressable>
  );
}

type Screen =
  | { kind: 'list' }
  | { kind: 'card'; doc: string }
  | { kind: 'edit'; doc: string }
  | { kind: 'new' }
  | { kind: 'share'; doc: string }
  | { kind: 'received'; id: string }
  | { kind: 'picker' };

function Address({ w, space }: { w: Workspace; space: string }) {
  const book = useContacts(w, space);
  const state = useWorkspace(w);
  const [screen, setScreen] = useState<Screen>({ kind: 'list' });
  const [view, setView] = useState<ContactView>('all');
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<ContactSelected | null>(null);
  const shown = useMemo(() => filterContacts(book.contacts, view, query), [book.contacts, view, query]);
  const doc = 'doc' in screen ? screen.doc : null;
  const card = book.get(doc);
  const home = () => setScreen({ kind: 'list' });

  useEffect(() => {
    if (doc && book.ready && !card) home();
  }, [doc, card, book.ready]);

  if (screen.kind === 'new')
    return (
      <Editor
        w={w}
        card={null}
        cancel={home}
        save={async (_, next) => {
          const made = await book.act(null, (d, sp) => createContact(d, sp, next), 'Could not save the contact.');
          setScreen(made ? { kind: 'card', doc: made } : { kind: 'list' });
        }}
      />
    );
  if (screen.kind === 'edit' && card)
    return (
      <Editor
        key={card.doc}
        w={w}
        card={card}
        cancel={() => setScreen({ kind: 'card', doc: card.doc })}
        save={async (base, next) => {
          await book.act(card.doc, (d, sp) => saveContact(d, sp, card.doc, base, next), 'Could not save the contact.');
          setScreen({ kind: 'card', doc: card.doc });
        }}
      />
    );
  if (screen.kind === 'share' && card)
    return <Share w={w} book={book} card={card} close={() => setScreen({ kind: 'card', doc: card.doc })} />;
  if (screen.kind === 'picker')
    return (
      <ContactPicker
        workspace={w}
        onPick={(event) => {
          setPicked(event);
          home();
        }}
        onCancel={home}
      />
    );
  if (screen.kind === 'received') {
    const r = book.inbox.find((x) => x.id === screen.id);
    if (r)
      return (
        <Review
          book={book}
          r={r}
          dismiss={() => {
            book.dismissReceived(r.id);
            home();
          }}
          save={async () => {
            const made = await book.act(null, (d, sp) => saveReceived(d, sp, r), 'Could not save the card.');
            book.dismissReceived(r.id);
            setScreen(made ? { kind: 'card', doc: made } : { kind: 'list' });
          }}
        />
      );
  }
  if (screen.kind === 'card' && card)
    return (
      <CardScreen
        w={w}
        book={book}
        card={card}
        back={home}
        edit={() => setScreen({ kind: 'edit', doc: card.doc })}
        share={() => setScreen({ kind: 'share', doc: card.doc })}
      />
    );

  return (
    <View style={s.page}>
      <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
        <View style={s.row}>
          <Text style={s.title} accessibilityRole="header">
            Contacts
          </Text>
          <Btn label="New contact" press={() => setScreen({ kind: 'new' })}>
            <Plus size={20} color="white" />
          </Btn>
        </View>
        <Text style={s.muted}>{syncLabel(state)}</Text>
        <TextInput
          style={s.input}
          placeholder="Search name, email, number or note"
          placeholderTextColor={p.muted}
          value={query}
          onChangeText={setQuery}
          autoCorrect={false}
          clearButtonMode="while-editing"
          accessibilityLabel="Search contacts"
        />
        <View style={s.chips}>
          {(['all', 'starred', 'trash'] as const).map((v) => (
            <Pressable
              key={v}
              accessibilityRole="button"
              accessibilityState={{ selected: view === v }}
              onPress={() => setView(v)}
              style={[s.tab, view === v && s.tabOn]}
            >
              <Text style={[s.tabText, view === v && { color: 'white' }]}>
                {v === 'all' ? 'All' : v === 'starred' ? 'Starred' : 'Trash'}
              </Text>
            </Pressable>
          ))}
          <Pressable accessibilityRole="button" onPress={() => setScreen({ kind: 'picker' })} style={s.tab}>
            <Text style={s.tabText}>Try the picker</Text>
          </Pressable>
        </View>
        {book.inbox.map((r) => (
          <Pressable
            key={r.id}
            accessibilityRole="button"
            onPress={() => setScreen({ kind: 'received', id: r.id })}
            style={[s.banner, s.row]}
          >
            <Inbox size={16} color="#2c2466" />
            <Text style={[s.bannerText, { flex: 1 }]}>
              {nameOf(r)} was shared with you by {senderName(book, r.from)}. Tap to review.
            </Text>
          </Pressable>
        ))}
        {book.gone && (
          <Pressable accessibilityRole="button" onPress={book.clearGone} style={s.banner}>
            <Text style={s.bannerText}>A contact was deleted on another device. Tap to dismiss.</Text>
          </Pressable>
        )}
        {[...book.revived].map((d) => (
          <Pressable key={d} accessibilityRole="button" onPress={() => book.dismissRevived(d)} style={s.banner}>
            <Text style={s.bannerText}>
              Restored {book.get(d)?.displayName ?? 'a contact'}: it was edited on another device while being deleted.
            </Text>
          </Pressable>
        ))}
        {picked && (
          <Pressable accessibilityRole="button" onPress={() => setPicked(null)} style={s.banner}>
            <Text style={s.bannerText}>
              Handed to open apps: {picked.displayName} (card {picked.id}) at {shortAddress(picked.address)}
            </Text>
          </Pressable>
        )}
        {!book.ready ? (
          <Text style={s.muted}>Opening contacts…</Text>
        ) : !shown.length ? (
          <View style={{ alignItems: 'center', gap: 8, paddingVertical: 40 }}>
            <ContactRound size={40} color={p.muted} strokeWidth={1.4} />
            <Text style={s.muted}>
              {query
                ? 'No matching contacts.'
                : view === 'trash'
                  ? 'Trash is empty.'
                  : view === 'starred'
                    ? 'Starred contacts appear here.'
                    : 'People you add appear here.'}
            </Text>
          </View>
        ) : (
          <View style={s.panel}>
            {shown.map((c) => (
              <Pressable
                key={c.doc}
                accessibilityRole="button"
                accessibilityLabel={c.displayName}
                onPress={() => setScreen({ kind: 'card', doc: c.doc })}
                style={({ pressed }) => [s.listRow, { opacity: pressed ? 0.6 : 1 }]}
              >
                <Face w={w} card={c} />
                <View style={{ flex: 1 }}>
                  <Text style={s.name} numberOfLines={1}>
                    {c.displayName}
                  </Text>
                  {!!(c.company || c.email[0] || c.phone[0]) && (
                    <Text style={s.muted} numberOfLines={1}>
                      {c.company || c.email[0]?.value || c.phone[0]?.value}
                    </Text>
                  )}
                </View>
                {c.starred && <Star size={15} color="#b58100" fill="#e8b730" />}
              </Pressable>
            ))}
          </View>
        )}
      </ScrollView>
    </View>
  );
}

const nameOf = (r: Received) =>
  [r.card.given, r.card.family].filter(Boolean).join(' ') || r.card.company || 'A contact';
const senderName = (book: Book, address: string) =>
  book.contacts.find((c) => !c.trashed && c.peer.some((e) => e.value === address))?.displayName ??
  shortAddress(address);

function Face({ w, card, big }: { w: Workspace; card: Contact; big?: boolean }) {
  const avatar = useAvatar(w, card.avatar);
  const size = big ? 96 : 40;
  const style = { width: size, height: size, borderRadius: size / 2 };
  if (avatar.status === 'local') return <Image source={{ uri: avatar.uri }} style={style} accessibilityIgnoresInvertColors />;
  return (
    <View style={[style, s.face, { backgroundColor: tint(card.id) }]}>
      <Text style={[s.faceText, big && { fontSize: 34 }]}>{initials(card.displayName)}</Text>
    </View>
  );
}

const icons: Record<Kind, typeof Phone> = { phone: Phone, email: Mail, peer: Smartphone };

function Bar({ back, title, right }: { back: () => void; title?: string; right?: React.ReactNode }) {
  return (
    <View style={[s.row, s.bar]}>
      <Pressable accessibilityRole="button" accessibilityLabel="Back" hitSlop={8} onPress={back} style={s.quiet}>
        <ChevronLeft size={24} color={ACCENT} />
      </Pressable>
      {title ? <Text style={s.head}>{title}</Text> : <View />}
      <View style={{ flexDirection: 'row' }}>{right}</View>
    </View>
  );
}

function CardScreen({
  w,
  book,
  card,
  back,
  edit,
  share,
}: {
  w: Workspace;
  book: Book;
  card: Contact;
  back: () => void;
  edit: () => void;
  share: () => void;
}) {
  const [handed, setHanded] = useState<string | null>(null);
  const run = (fn: Parameters<Book['act']>[1]) => book.act(card.doc, fn);
  const role = [card.title, card.company].filter(Boolean).join(' · ');
  return (
    <View style={s.page}>
      <Bar
        back={back}
        right={
          !card.trashed && (
            <>
              <Btn quiet label={card.starred ? 'Unstar' : 'Star'} press={() => void run((d, sp) => setStarred(d, sp, card.doc, !card.starred))}>
                <Star size={22} color={card.starred ? '#b58100' : ACCENT} fill={card.starred ? '#e8b730' : 'none'} />
              </Btn>
              <Btn quiet text="Edit" press={edit} />
            </>
          )
        }
      />
      <ScrollView contentContainerStyle={s.content}>
        <View style={{ alignItems: 'center', gap: 8 }}>
          <Face w={w} card={card} big />
          <Text style={[s.title, { textAlign: 'center', fontSize: 28 }]} selectable>
            {card.displayName}
          </Text>
          {!!role && <Text style={s.muted}>{role}</Text>}
        </View>
        {KINDS.map(
          (kind) =>
            card[kind].length > 0 && (
              <View key={kind} style={s.panel}>
                <Text style={s.section}>{kindNames[kind].many}</Text>
                {card[kind].map((e) => {
                  const Icon = icons[kind];
                  return (
                    <View key={e.id} style={s.entry}>
                      <Icon size={18} color={p.muted} />
                      <View style={{ flex: 1 }}>
                        <Text style={s.body} selectable>
                          {e.value}
                        </Text>
                        {!!e.label && <Text style={s.muted}>{e.label}</Text>}
                      </View>
                      {kind === 'peer' && !card.trashed && (
                        <Btn
                          quiet
                          text={handed === e.id ? 'Handed' : 'Use in apps'}
                          press={() => {
                            if (publishSelection(w, choiceFromContact(card), e.id)) setHanded(e.id);
                          }}
                        />
                      )}
                    </View>
                  );
                })}
              </View>
            ),
        )}
        {!!card.notes && (
          <View style={s.panel}>
            <Text style={s.section}>Notes</Text>
            <Text style={s.body} selectable>
              {card.notes}
            </Text>
          </View>
        )}
        <View style={s.panel}>
          {card.trashed ? (
            <>
              <Btn quiet text="Restore" press={() => void run((d, sp) => setTrashed(d, sp, card.doc, false))} />
              <Btn
                quiet
                danger
                text="Delete forever"
                press={() =>
                  Alert.alert('Delete forever?', `${card.displayName} is removed from all your devices.`, [
                    { text: 'Cancel', style: 'cancel' },
                    {
                      text: 'Delete',
                      style: 'destructive',
                      onPress: async () => {
                        book.forget(card.doc);
                        await book.act(null, (d, sp) => deleteForever(d, sp, card.doc));
                        back();
                      },
                    },
                  ])
                }
              />
            </>
          ) : (
            <>
              <Btn quiet text="Share card" press={share} />
              <Btn quiet danger text="Move to trash" press={() => void run((d, sp) => setTrashed(d, sp, card.doc, true))} />
            </>
          )}
        </View>
        <Text style={[s.muted, { fontSize: 13 }]}>
          Private to your linked devices. Only Share card sends it to someone else.
          {card.avatar ? '' : ' Photos can be added from the Mac.'}
        </Text>
      </ScrollView>
    </View>
  );
}

function Editor({
  w,
  card,
  save,
  cancel,
}: {
  w: Workspace;
  card: Contact | null;
  save: (base: Draft, next: Draft) => Promise<void>;
  cancel: () => void;
}) {
  const editor = useDraft(card);
  const { draft, edit, problems } = editor;
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const state = useWorkspace(w);
  const show = (key: string) => (tried ? problems[key] : undefined);
  const others = [...new Set([...state.nearby, ...state.devices])].filter((a) => a !== state.address);
  const submit = async () => {
    setTried(true);
    if (!editor.valid || busy) return;
    if (card && !editor.dirty) return cancel();
    setBusy(true);
    try {
      await save(editor.base, editor.clean());
    } finally {
      setBusy(false);
    }
  };
  const fields: [keyof Draft & ('given' | 'family' | 'company' | 'title'), string][] = [
    ['given', 'First name'],
    ['family', 'Last name'],
    ['company', 'Company'],
    ['title', 'Job title'],
  ];
  return (
    <KeyboardAvoidingView style={s.page} behavior="padding">
      <Bar
        back={cancel}
        title={card ? 'Edit contact' : 'New contact'}
        right={<Btn quiet text={busy ? 'Saving…' : 'Save'} disabled={busy} press={() => void submit()} />}
      />
      <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
        {editor.updated && (
          <Pressable accessibilityRole="button" onPress={editor.dismissUpdated} style={s.banner}>
            <Text style={s.bannerText}>
              Updated with changes from another device.
              {editor.conflicts.length > 0 && ' Some of your edits differ from theirs and will replace them when you save.'}
            </Text>
          </Pressable>
        )}
        <View style={s.panel}>
          {fields.map(([key, label]) => (
            <TextInput
              key={key}
              style={s.input}
              placeholder={label}
              placeholderTextColor={p.muted}
              accessibilityLabel={label}
              value={draft[key]}
              onChangeText={(v) => edit(key, v)}
              textContentType={key === 'given' ? 'givenName' : key === 'family' ? 'familyName' : key === 'company' ? 'organizationName' : 'jobTitle'}
            />
          ))}
        </View>
        {KINDS.map((kind) => (
          <View key={kind} style={s.panel}>
            <Text style={s.section}>{kindNames[kind].many}</Text>
            {draft[kind].map((e, i) => (
              <View key={e.id} style={{ gap: 6 }}>
                <View style={s.row}>
                  <TextInput
                    style={[s.input, { width: 96 }]}
                    placeholder="label"
                    placeholderTextColor={p.muted}
                    accessibilityLabel={`Label for ${kindNames[kind].one} ${i + 1}`}
                    value={e.label}
                    autoCapitalize="none"
                    onChangeText={(v) => edit(kind, draft[kind].map((x) => (x.id === e.id ? { ...x, label: v } : x)))}
                  />
                  <TextInput
                    style={[s.input, { flex: 1 }, !!show(`${kind}.${e.id}`) && { borderColor: '#c2443a' }]}
                    placeholder={kind === 'peer' ? 'off1…' : kind === 'email' ? 'name@example.org' : '+1 555 0100'}
                    placeholderTextColor={p.muted}
                    accessibilityLabel={`${kindNames[kind].one} ${i + 1}`}
                    value={e.value}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType={kind === 'phone' ? 'phone-pad' : kind === 'email' ? 'email-address' : 'default'}
                    onChangeText={(v) => edit(kind, draft[kind].map((x) => (x.id === e.id ? { ...x, value: v } : x)))}
                  />
                  <Btn quiet label={`Remove ${kindNames[kind].one} ${i + 1}`} press={() => edit(kind, draft[kind].filter((x) => x.id !== e.id))}>
                    <X size={18} color={p.muted} />
                  </Btn>
                </View>
                {!!show(`${kind}.${e.id}`) && <Text style={s.error}>{show(`${kind}.${e.id}`)}</Text>}
                {kind === 'peer' && !e.value && others.length > 0 && (
                  <View style={s.chips}>
                    {others.map((a) => (
                      <Pressable
                        key={a}
                        accessibilityRole="button"
                        onPress={() => edit(kind, draft[kind].map((x) => (x.id === e.id ? { ...x, value: a } : x)))}
                        style={s.tab}
                      >
                        <Text style={s.tabText}>
                          {state.devices.includes(a) ? 'Linked' : 'Nearby'} {shortAddress(a)}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                )}
              </View>
            ))}
            {!!show(kind) && <Text style={s.error}>{show(kind)}</Text>}
            <Btn quiet text={`Add ${kindNames[kind].one}`} press={() => edit(kind, [...draft[kind], newEntry(defaultLabels[kind][0])])} />
          </View>
        ))}
        <View style={s.panel}>
          <Text style={s.section}>Notes</Text>
          <TextInput
            style={[s.input, { minHeight: 90, textAlignVertical: 'top' }]}
            multiline
            accessibilityLabel="Notes"
            value={draft.notes}
            onChangeText={(v) => edit('notes', v)}
          />
        </View>
        {!!show('card') && <Text style={s.error}>{show('card')}</Text>}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function Share({ w, book, card, close }: { w: Workspace; book: Book; card: Contact; close: () => void }) {
  const [include, setInclude] = useState<Include>({ phone: true, email: true, peer: true });
  const [to, setTo] = useState<ContactSelected | null>(null);
  const [typed, setTyped] = useState('');
  const [choosing, setChoosing] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const address = to?.address ?? typed.trim().toLowerCase();
  const status = message ? book.sent[message] : undefined;
  const preview = cardFor(card, include);
  if (choosing)
    return (
      <ContactPicker
        workspace={w}
        title="Send to"
        requireAddress
        publish={false}
        onPick={(event) => {
          setTo(event);
          setChoosing(false);
        }}
        onCancel={() => setChoosing(false)}
      />
    );
  return (
    <View style={s.page}>
      <Bar back={close} title={`Share ${card.displayName}`} />
      <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
        <Text style={s.muted}>
          The card goes to one person as an encrypted message. Notes and the photo stay on your devices.
        </Text>
        <View style={s.panel}>
          <Text style={s.section}>Send to</Text>
          {to ? (
            <View style={s.row}>
              <Text style={[s.body, { flex: 1 }]}>
                {to.displayName} · {shortAddress(to.address)}
              </Text>
              <Btn quiet text="Change" press={() => setTo(null)} />
            </View>
          ) : (
            <>
              <TextInput
                style={s.input}
                placeholder="off1… device address"
                placeholderTextColor={p.muted}
                accessibilityLabel="Recipient device address"
                autoCapitalize="none"
                autoCorrect={false}
                value={typed}
                onChangeText={setTyped}
              />
              <Btn quiet text="Choose from contacts" press={() => setChoosing(true)} />
            </>
          )}
        </View>
        <View style={s.panel}>
          <Text style={s.section}>Include</Text>
          {KINDS.map((k) => (
            <View key={k} style={s.row}>
              <Text style={s.body}>
                {kindNames[k].many} ({card[k].length})
              </Text>
              <Switch
                accessibilityLabel={`Include ${kindNames[k].many}`}
                value={include[k] && card[k].length > 0}
                disabled={!card[k].length}
                onValueChange={(v) => setInclude({ ...include, [k]: v })}
              />
            </View>
          ))}
        </View>
        <View style={s.panel}>
          <Text style={s.section}>What will be sent</Text>
          <Text style={s.body}>
            {[preview.given, preview.family].filter(Boolean).join(' ') || preview.company || 'Unnamed'}
          </Text>
          {KINDS.flatMap((k) =>
            preview[k].map((e) => (
              <Text key={k + e.value} style={s.muted}>
                {k === 'peer' ? shortAddress(e.value) : e.value}
              </Text>
            )),
          )}
        </View>
        <Btn
          text={message ? 'Sent' : 'Send card'}
          disabled={!isPeerAddress(address) || !!message}
          press={async () => {
            const id = await book.share(address, preview);
            if (id) setMessage(id);
          }}
        />
        {status && (
          <Text style={s.muted} accessibilityLiveRegion="polite">
            {status === 'delivered'
              ? 'Delivered.'
              : status === 'failed'
                ? 'Not delivered. Try again when the other device is nearby.'
                : 'Waiting for the other device. It is delivered when it comes into range.'}
          </Text>
        )}
      </ScrollView>
    </View>
  );
}

function Review({ book, r, save, dismiss }: { book: Book; r: Received; save: () => void; dismiss: () => void }) {
  return (
    <View style={s.page}>
      <Bar back={dismiss} title="Shared card" />
      <ScrollView contentContainerStyle={s.content}>
        <Text style={s.title}>{nameOf(r)}</Text>
        <Text style={s.muted}>
          Shared by {senderName(book, r.from)} on {new Date(r.at).toLocaleString()}. Nothing is saved until you
          choose Save.
        </Text>
        <View style={s.panel}>
          {!!(r.card.title || r.card.company) && (
            <Text style={s.body}>{[r.card.title, r.card.company].filter(Boolean).join(' · ')}</Text>
          )}
          {KINDS.flatMap((k) =>
            r.card[k].map((e) => (
              <Text key={k + e.value} style={s.body}>
                {k === 'peer' ? shortAddress(e.value) : e.value}
                {e.label ? ` · ${e.label}` : ''}
              </Text>
            )),
          )}
        </View>
        <Btn text="Save to contacts" press={save} />
        <Btn quiet text="Dismiss" press={dismiss} />
      </ScrollView>
    </View>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: p.paper },
  content: { padding: 18, gap: 12, paddingBottom: 60 },
  title: { fontWeight: '700', color: p.ink, fontSize: 32, letterSpacing: -1 },
  head: { fontWeight: '600', fontSize: 18, color: p.ink, flexShrink: 1 },
  section: { fontWeight: '600', fontSize: 13, color: p.muted },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  bar: { paddingHorizontal: 8, paddingVertical: 4, borderBottomWidth: 1, borderColor: '#0000001a' },
  muted: { color: p.muted, fontSize: 14 },
  body: { fontSize: 16, color: p.ink },
  error: { color: '#a1281d', fontSize: 13 },
  name: { fontSize: 17, fontWeight: '600', color: p.ink },
  panel: {
    backgroundColor: 'white',
    padding: 14,
    borderRadius: 16,
    gap: 8,
    borderColor: p.rule,
    borderWidth: 1,
  },
  listRow: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 52 },
  entry: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 44 },
  face: { alignItems: 'center', justifyContent: 'center' },
  faceText: { fontWeight: '700', color: '#2c3a38', fontSize: 15 },
  input: {
    color: p.ink,
    fontSize: 16,
    padding: 11,
    borderWidth: 1,
    borderRadius: 12,
    borderColor: p.rule,
    backgroundColor: 'white',
  },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
  tab: {
    paddingVertical: 7,
    paddingHorizontal: 14,
    borderRadius: 99,
    borderWidth: 1,
    borderColor: p.rule,
    backgroundColor: 'white',
  },
  tabOn: { backgroundColor: ACCENT, borderColor: ACCENT },
  tabText: { color: p.ink, fontWeight: '500' },
  banner: { backgroundColor: '#efecfb', padding: 10, borderRadius: 10, gap: 8 },
  bannerText: { color: '#2c2466', fontSize: 13 },
  button: {
    backgroundColor: ACCENT,
    paddingVertical: 11,
    paddingHorizontal: 16,
    borderRadius: 12,
    alignItems: 'center',
    minHeight: 44,
    justifyContent: 'center',
  },
  buttonText: { fontWeight: '600', color: 'white', fontSize: 15 },
  quiet: { padding: 8, minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center' },
  quietText: { color: ACCENT, fontWeight: '600', fontSize: 15 },
});
