import { EmptyState } from '@suite/ui/mobile';
import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  AppState,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  ArrowLeft,
  BookUser,
  Check,
  CheckCheck,
  CircleAlert,
  Clock,
  MessageSquarePlus,
  Reply,
  Send,
  Trash2,
  Users,
  X,
} from 'lucide-react-native';
import type { AppProps, Workspace } from '@suite/workspace';
import ContactPicker from '../../contacts/ios/ContactPicker';
import { palette as p, useWorkspace } from '@suite/ui';
import { shortAddress } from '../shared/contacts';
import { MAX_TEXT, isAddress } from '../shared/protocol';
import { conversationTitle, type Conversation, type Member, type Message } from '../shared/schema';
import type { ChatStore } from '../shared/store';
import { deliveryLabel, preview, timeLabel, typingLine, useChatStore, useDraft, useSelection } from '../shared/useChat';
import { deviceNoun } from '@suite/ui/native';

const ACCENT = '#168060';
const SOFT = '#e3f2ec';

export default function ChatPhone({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  const { store } = useChatStore(workspace);
  const [conv, select] = useSelection(store);
  const [composing, setComposing] = useState(false);
  if (!store)
    return (
      <View style={s.page}>
        <Text style={[s.muted, { margin: 18 }]}>Opening your conversations…</Text>
      </View>
    );
  const open = (id: string | null) => {
    if (id) select(id);
    setComposing(false);
  };
  if (composing) return <NewChat w={workspace} store={store} done={open} cancel={() => setComposing(false)} />;
  if (conv) return <Thread key={conv.id} store={store} conv={conv} back={() => select(null)} />;
  return (
    <View style={s.page}>
      <View style={[s.row, s.top]}>
        <Text accessibilityRole="header" style={s.title}>Chat</Text>
        <Pressable accessibilityRole="button" style={s.button} onPress={() => setComposing(true)}>
          <MessageSquarePlus size={16} color="white" />
          <Text style={s.buttonText}>New chat</Text>
        </Pressable>
      </View>
      <Text style={[s.muted, s.pad]}>
        {state.nearby.length
          ? `${state.nearby.length} ${state.nearby.length === 1 ? 'device' : 'devices'} in reach`
          : 'No devices in reach · messages wait and send later'}
      </Text>
      {!state.space && (
        <Text style={s.note}>
          This {deviceNoun} has no personal workspace yet. Chat still works: conversations are kept on this {deviceNoun} only.
        </Text>
      )}
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 18 }}>
        {store.conversations.length === 0 && <EmptyState id="chat">Start a new chat to send a message to a person or a group.</EmptyState>}
        {store.conversations.map((c) => {
          const unread = store.unread(c);
          const typing = typingLine(store, c);
          return (
            <Pressable
              key={c.id}
              accessibilityRole="button"
              onPress={() => select(c.id)}
              style={({ pressed }) => [s.conv, pressed && { backgroundColor: SOFT }]}
            >
              <Avatar name={conversationTitle(c, (m) => m.name)} group={c.kind === 'group'} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <View style={s.row}>
                  <Text style={s.convName} numberOfLines={1}>
                    {conversationTitle(c, (m) => store.label(m.address))}
                  </Text>
                  {c.messages.length > 0 && <Text style={s.small}>{timeLabel(c.messages[c.messages.length - 1].at)}</Text>}
                </View>
                <View style={s.row}>
                  <Text style={[s.small, { flex: 1 }, typing ? s.typing : null]} numberOfLines={1}>
                    {typing ?? preview(c)}
                  </Text>
                  {unread > 0 && <Text style={s.badge}>{unread}</Text>}
                </View>
              </View>
            </Pressable>
          );
        })}
        <View style={[s.panel, { margin: 14 }]}>
          <Text style={s.small}>Your chat address. Share it so someone can message this {deviceNoun}.</Text>
          <Text selectable style={s.code}>
            {state.address}
          </Text>
        </View>
        <Pressable accessibilityRole="button" onPress={onClose} style={[s.pad, { paddingVertical: 8 }]}>
          <Text style={{ color: ACCENT, fontWeight: '600' }}>Back to apps</Text>
        </Pressable>
      </ScrollView>
    </View>
  );
}

function Avatar({ name, group }: { name: string; group?: boolean }) {
  const parts = name.replace(/·.*$/, '').trim().split(/\s+/);
  const text = ((parts[0]?.[0] ?? '?') + (parts.length > 1 ? (parts[parts.length - 1][0] ?? '') : '')).toUpperCase();
  return (
    <View style={s.avatar}>
      {group ? <Users size={16} color="white" /> : <Text style={{ color: 'white', fontWeight: '700' }}>{text}</Text>}
    </View>
  );
}

function Header({ title, subtitle, back, right }: { title: string; subtitle?: string; back: () => void; right?: React.ReactNode }) {
  return (
    <View style={[s.row, s.header]}>
      <Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={back} hitSlop={8} style={s.icon}>
        <ArrowLeft size={20} color={p.ink} />
      </Pressable>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={s.head} numberOfLines={1}>
          {title}
        </Text>
        {subtitle ? (
          <Text style={s.small} numberOfLines={1}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {right}
    </View>
  );
}

function NewChat({
  w,
  store,
  done,
  cancel,
}: {
  w: Workspace;
  store: ChatStore;
  done: (id: string | null) => void;
  cancel: () => void;
}) {
  const [group, setGroup] = useState(false);
  const [picking, setPicking] = useState(false);
  // People picked from Contacts for a group, before the group exists.
  const [added, setAdded] = useState<Member[]>([]);
  const known = store.people();
  const people = [
    ...known,
    ...added.filter((m) => !known.some((k) => k.address === m.address)).map((m) => ({ ...m, label: m.name })),
  ];
  const [picked, setPicked] = useState<string[]>([]);
  const [title, setTitle] = useState('');
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const trimmed = address.trim();
  const problem =
    !trimmed ? null : trimmed === store.me ? `That is this ${deviceNoun}.` : !isAddress(trimmed) ? 'Not a chat address. It starts with off1.' : null;
  if (picking)
    return (
      <ContactPicker
        workspace={w}
        title={group ? 'Add to group' : 'Message a contact'}
        requireAddress
        publish={false}
        onCancel={() => setPicking(false)}
        onPick={(e) => {
          const person: Member = { address: e.address, name: e.displayName, contactId: e.id };
          if (e.address === store.me) return;
          if (!group) return void store.openDirect(person).then(done);
          setAdded([...added.filter((m) => m.address !== e.address), person]);
          setPicked([...picked.filter((a) => a !== e.address), e.address]);
          setPicking(false);
        }}
      />
    );
  return (
    <View style={s.page}>
      <Header
        title={group ? 'New group' : 'New chat'}
        back={cancel}
        right={
          <Pressable accessibilityRole="button" onPress={() => setGroup(!group)} style={s.chip}>
            <Text style={{ color: p.ink, fontWeight: '600' }}>{group ? 'Direct' : 'Group'}</Text>
          </Pressable>
        }
      />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
        <ScrollView contentContainerStyle={{ padding: 14, gap: 10 }} keyboardShouldPersistTaps="handled">
          <Pressable accessibilityRole="button" style={s.button} onPress={() => setPicking(true)}>
            <BookUser size={16} color="white" />
            <Text style={s.buttonText}>{group ? 'Add from Contacts' : 'Choose from Contacts'}</Text>
          </Pressable>
          {people.length > 0 && <Text style={s.small}>{group ? 'Pick at least two people' : 'Recent'}</Text>}
          {group && <TextInput style={s.input} placeholder="Group name (optional)" maxLength={80} value={title} onChangeText={setTitle} />}
          {people.map((person) => {
            const on = picked.includes(person.address);
            return (
              <Pressable
                key={person.address}
                accessibilityRole={group ? 'checkbox' : 'button'}
                accessibilityState={{ checked: on, disabled: group && !!person.example }}
                disabled={group && !!person.example}
                onPress={() => {
                  if (!group) void store.openDirect(person).then(done);
                  else setPicked(on ? picked.filter((a) => a !== person.address) : [...picked, person.address]);
                }}
                style={[s.person, on && { backgroundColor: SOFT }, group && person.example && { opacity: 0.5 }]}
              >
                <Avatar name={person.name} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={s.convName} numberOfLines={1}>
                    {person.label}
                  </Text>
                  <Text style={s.small}>
                    {person.example ? 'Example · ' : person.contactId ? 'Contact · ' : ''}
                    {shortAddress(person.address)}
                  </Text>
                </View>
                {group && on && <Check size={18} color={ACCENT} />}
              </Pressable>
            );
          })}
          {group ? (
            <Pressable
              accessibilityRole="button"
              disabled={picked.length < 2}
              style={[s.button, picked.length < 2 && { opacity: 0.4 }]}
              onPress={() =>
                void store.createGroup(title, people.filter((x) => picked.includes(x.address))).then(done)
              }
            >
              <Text style={s.buttonText}>Create group</Text>
            </Pressable>
          ) : (
            <View style={[s.panel, { gap: 8 }]}>
              <Text style={s.head}>Message an address</Text>
              <TextInput style={s.input} placeholder="Name" maxLength={80} value={name} onChangeText={setName} />
              <TextInput
                style={s.input}
                placeholder="off1…"
                autoCapitalize="none"
                autoCorrect={false}
                value={address}
                onChangeText={setAddress}
              />
              {problem && <Text style={s.error}>{problem}</Text>}
              <Pressable
                accessibilityRole="button"
                disabled={!trimmed || !!problem}
                style={[s.button, (!trimmed || !!problem) && { opacity: 0.4 }]}
                onPress={() => void store.openDirect({ address: trimmed, name }).then(done)}
              >
                <Text style={s.buttonText}>Start chat</Text>
              </Pressable>
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

function Thread({ store, conv, back }: { store: ChatStore; conv: Conversation; back: () => void }) {
  const { draft, setDraft, send } = useDraft(store, conv);
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const scroll = useRef<ScrollView>(null);
  const label = (m: Member) => store.label(m.address);
  const title = conversationTitle(conv, label);
  const typing = typingLine(store, conv);
  const unread = store.unread(conv);

  useEffect(() => {
    const mark = () => {
      if (AppState.currentState === 'active' && unread) void store.markRead(conv.id);
    };
    mark();
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') mark();
      else store.typing(conv.id, '');
    });
    return () => sub.remove();
  }, [store, conv.id, unread]);
  useEffect(() => () => store.typing(conv.id, ''), [store, conv.id]);

  const quoted = store.message(replyTo ?? undefined);
  const tooLong = Array.from(draft).length > MAX_TEXT;
  const subtitle = conv.example
    ? 'Example contact · nothing is sent'
    : conv.kind === 'group'
      ? conv.members.map(label).join(', ')
      : `${shortAddress(conv.members[0]?.address ?? '')} · ${store.reachable(conv) ? 'in reach' : 'messages wait'}`;
  const remove = () =>
    Alert.alert('Delete conversation?', `Removes the conversation with ${title} from this ${deviceNoun}. The other side keeps its copy.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => void store.deleteConversation(conv.id).then(back) },
    ]);

  return (
    <View style={s.page}>
      <Header
        title={title}
        subtitle={subtitle}
        back={back}
        right={
          <Pressable accessibilityRole="button" accessibilityLabel="Delete conversation" onPress={remove} hitSlop={8} style={s.icon}>
            <Trash2 size={18} color={p.muted} />
          </Pressable>
        }
      />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding" keyboardVerticalOffset={60}>
        <ScrollView
          ref={scroll}
          style={{ flex: 1, backgroundColor: '#fbfcfa' }}
          contentContainerStyle={{ padding: 12, gap: 4 }}
          onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: true })}
          keyboardShouldPersistTaps="handled"
        >
          {conv.messages.length === 0 && <Text style={[s.muted, { textAlign: 'center', marginTop: 24 }]}>Say hello.</Text>}
          {conv.messages.map((m, i) => (
            <Bubble
              key={m.id}
              store={store}
              m={m}
              showSender={conv.kind === 'group' && !m.mine && conv.messages[i - 1]?.from !== m.from}
              reply={() => setReplyTo(m.id)}
            />
          ))}
          {typing && <Text style={[s.small, s.typing]}>{typing}</Text>}
        </ScrollView>
        {quoted && (
          <View style={[s.row, s.replying]}>
            <Reply size={14} color={p.muted} />
            <Text style={[s.small, { flex: 1 }]} numberOfLines={1}>
              Replying to {quoted.mine ? 'yourself' : store.label(quoted.from)}: {quoted.text}
            </Text>
            <Pressable accessibilityRole="button" accessibilityLabel="Cancel reply" onPress={() => setReplyTo(null)} hitSlop={8}>
              <X size={16} color={p.muted} />
            </Pressable>
          </View>
        )}
        {tooLong && <Text style={[s.error, { paddingHorizontal: 14 }]}>Messages can be up to {MAX_TEXT} characters.</Text>}
        <View style={[s.row, s.compose]}>
          <TextInput
            style={[s.input, { flex: 1, maxHeight: 120 }]}
            multiline
            editable={!conv.example}
            placeholder={conv.example ? 'Example contacts cannot receive messages' : 'Message'}
            value={draft}
            onChangeText={setDraft}
            onBlur={() => store.typing(conv.id, '')}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Send"
            disabled={conv.example || !draft.trim() || tooLong}
            onPress={() =>
              void send(replyTo ?? undefined).then((ok) => {
                if (ok) setReplyTo(null);
              })
            }
            style={[s.send, (conv.example || !draft.trim() || tooLong) && { opacity: 0.4 }]}
          >
            <Send size={18} color="white" />
          </Pressable>
        </View>
      </KeyboardAvoidingView>
    </View>
  );
}

function Bubble({ store, m, showSender, reply }: { store: ChatStore; m: Message; showSender: boolean; reply: () => void }) {
  const quoted = store.message(m.re);
  const d = deliveryLabel(m);
  const failed = d?.state === 'failed';
  return (
    <Pressable
      onLongPress={reply}
      onPress={failed ? () => void store.retry(m.id) : undefined}
      accessibilityHint="Long press to reply"
      style={[s.bubble, m.mine ? s.mine : s.theirs]}
    >
      {showSender && <Text style={[s.small, { color: ACCENT, fontWeight: '600' }]}>{store.label(m.from)}</Text>}
      {m.re ? (
        <View style={s.quote}>
          <Text style={s.small} numberOfLines={2}>
            {quoted ? `${quoted.mine ? 'You' : store.label(quoted.from)}: ${quoted.text}` : `A message not on this ${deviceNoun}`}
          </Text>
        </View>
      ) : null}
      <Text style={{ color: p.ink, fontSize: 16 }}>{m.text}</Text>
      <View style={[s.row, { justifyContent: 'flex-end', gap: 4 }]}>
        <Text style={[s.small, { fontSize: 11 }]}>{timeLabel(m.at)}</Text>
        {d && (
          <View accessible accessibilityLabel={d.text} style={[s.row, { gap: 2 }]}>
            {d.state === 'queued' ? (
              <Clock size={13} color={p.muted} />
            ) : d.state === 'sent' ? (
              <Check size={13} color={p.muted} />
            ) : d.state === 'failed' ? (
              <>
                <CircleAlert size={13} color="#b3261e" />
                <Text style={[s.error, { fontSize: 11 }]}>Tap to retry</Text>
              </>
            ) : (
              <CheckCheck size={13} color={d.state === 'read' ? '#1966c6' : p.muted} />
            )}
          </View>
        )}
      </View>
    </Pressable>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: p.paper },
  top: { paddingHorizontal: 14, paddingTop: 4, paddingBottom: 4 },
  pad: { paddingHorizontal: 14 },
  title: { fontWeight: '700', color: p.ink, fontSize: 28, letterSpacing: -1 },
  head: { fontWeight: '600', fontSize: 17, color: p.ink },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  muted: { color: p.muted, fontSize: 14 },
  small: { color: p.muted, fontSize: 13 },
  error: { color: '#b3261e', fontSize: 13 },
  typing: { color: ACCENT, fontStyle: 'italic' },
  note: {
    marginHorizontal: 14,
    marginTop: 8,
    padding: 10,
    borderRadius: 12,
    backgroundColor: '#fff7e6',
    color: p.ink,
    fontSize: 13,
  },
  panel: { backgroundColor: 'white', padding: 14, borderRadius: 16, gap: 6, borderColor: p.rule, borderWidth: 1 },
  code: { fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace', fontSize: 12, color: p.ink },
  button: {
    justifyContent: 'center',
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    alignSelf: 'flex-start',
    paddingVertical: 9,
    paddingHorizontal: 14,
    borderRadius: 12,
    backgroundColor: ACCENT,
  },
  buttonText: { color: 'white', fontWeight: '600' },
  icon: { width: 44, height: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  chip: { paddingVertical: 7, paddingHorizontal: 14, borderRadius: 99, borderWidth: 1, borderColor: p.rule, backgroundColor: 'white' },
  header: { paddingHorizontal: 8, paddingVertical: 6, borderBottomWidth: 1, borderColor: p.rule, backgroundColor: 'white' },
  conv: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 10 },
  convName: { fontWeight: '600', color: p.ink, fontSize: 16, flexShrink: 1 },
  avatar: { width: 40, height: 40, borderRadius: 20, backgroundColor: ACCENT, alignItems: 'center', justifyContent: 'center' },
  badge: {
    minWidth: 20,
    paddingHorizontal: 6,
    borderRadius: 10,
    overflow: 'hidden',
    backgroundColor: ACCENT,
    color: 'white',
    fontSize: 12,
    fontWeight: '700',
    textAlign: 'center',
  },
  person: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 8, borderRadius: 12 },
  input: {
    borderWidth: 1,
    borderColor: p.rule,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 9,
    backgroundColor: 'white',
    fontSize: 16,
    color: p.ink,
  },
  bubble: { maxWidth: '82%', borderRadius: 16, paddingHorizontal: 12, paddingTop: 7, paddingBottom: 5, borderWidth: 1, gap: 2 },
  mine: { alignSelf: 'flex-end', backgroundColor: SOFT, borderColor: '#c7e3d8' },
  theirs: { alignSelf: 'flex-start', backgroundColor: 'white', borderColor: p.rule },
  quote: { borderLeftWidth: 3, borderLeftColor: ACCENT, paddingLeft: 8, marginVertical: 2 },
  replying: { paddingHorizontal: 14, paddingVertical: 6, borderTopWidth: 1, borderColor: p.rule, backgroundColor: 'white' },
  compose: { padding: 10, borderTopWidth: 1, borderColor: p.rule, backgroundColor: 'white', alignItems: 'flex-end' },
  send: { width: 42, height: 42, borderRadius: 21, backgroundColor: ACCENT, alignItems: 'center', justifyContent: 'center' },
});
