import { EmptyState } from '@suite/ui/mobile';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, AppState, Image, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { ChevronLeft, PenSquare, Reply, RotateCw, Send, Trash2, X } from 'lucide-react-native';
import type { AppProps, Workspace } from '@suite/workspace';
import { palette as p, useWorkspace } from '@suite/ui';
import { pickAsset } from '@suite/workspace/pick';
import ContactPicker from '../../contacts/ios/ContactPicker';
import { describe, type Source } from '../shared/attachments';
import { formatSize, toBase64 } from '../shared/bytes';
import { detail, fromTyped, pickerList, shortAddress } from '../shared/people';
import { C, type Attachment, type Draft, type Letter, type Recipient } from '../shared/schema';
import type { Thread } from '../shared/store';
import { deliveryLabel, formatTime, syncLabel, useMail, useSharedText, type Mail } from '../shared/useMail';
import { chooseFile as chooseLocalFile, openInQuickLook } from './native';
import { deviceNoun } from '@suite/ui/native';

const RED = '#ce4948';
const OK = '#148059';

export default function MailPhone({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <View style={s.page}>
        <View style={[s.panel, { margin: 18 }]}>
          <Text style={s.head}>Link this {deviceNoun} first</Text>
          <Text style={s.muted}>
            Mail keeps letters, drafts and the outbox in the workspace you share with your Mac. Open Devices and scan
            the Mac’s link code, then come back.
          </Text>
          <Btn text="Back" press={onClose} />
        </View>
      </View>
    );
  return <Home key={state.space} w={workspace} space={state.space} />;
}

function Btn({ text, press, primary, disabled, children }: { text?: string; press: () => void; primary?: boolean; disabled?: boolean; children?: React.ReactNode }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={text}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={press}
      hitSlop={6}
      style={({ pressed }) => [s.button, primary && s.primary, { opacity: disabled ? 0.4 : pressed ? 0.7 : 1 }]}
    >
      {children}
      {text !== undefined && <Text style={[s.buttonText, primary && { color: 'white' }]}>{text}</Text>}
    </Pressable>
  );
}

type Folder = 'inbox' | 'outbox' | 'sent' | 'drafts';
type Screen = { kind: 'list' } | { kind: 'thread'; id: string } | { kind: 'draft'; doc: string } | { kind: 'contacts'; doc: string };

function useNamer(mail: Mail) {
  return useCallback(
    (a: string) => (a === mail.me ? `this ${deviceNoun}` : mail.net.devices.includes(a) ? `your device ${shortAddress(a)}` : shortAddress(a)),
    [mail.me, mail.net.devices],
  );
}

function Home({ w, space }: { w: Workspace; space: string }) {
  const mail = useMail(w, space);
  const [folder, setFolder] = useState<Folder>('inbox');
  const [screen, setScreen] = useState<Screen>({ kind: 'list' });
  // Drafts flush when the app leaves the foreground.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => {
      if (st !== 'active') void mail.flushPending();
    });
    return () => sub.remove();
  }, [mail.flushPending]); // eslint-disable-line react-hooks/exhaustive-deps
  const openDraft = (doc: string | undefined) => doc && setScreen({ kind: 'draft', doc });
  const back = () => setScreen({ kind: 'list' });

  const banner = mail.problem ? (
    <Pressable onPress={mail.clearProblem} style={s.banner} accessibilityRole="alert">
      <Text style={{ color: p.ink }}>{mail.problem}</Text>
      <Text style={s.muted}>Tap to dismiss</Text>
    </Pressable>
  ) : null;

  if (screen.kind === 'thread') {
    const t = mail.thread(screen.id);
    return (
      <Page back={back} title={t?.subject || 'Letter'}>
        {banner}
        {t ? <ThreadView mail={mail} thread={t} onReply={openDraft} /> : <Text style={s.muted}>This conversation is gone.</Text>}
      </Page>
    );
  }
  if (screen.kind === 'contacts') {
    const doc = screen.doc;
    return (
      <ContactPicker
        workspace={w}
        title="Write to"
        requireAddress
        // Mail adds the person itself, so the event is not broadcast again.
        publish={false}
        onPick={(event) => {
          void mail.addContact(doc, event);
          setScreen({ kind: 'draft', doc });
        }}
        onCancel={() => setScreen({ kind: 'draft', doc })}
      />
    );
  }
  if (screen.kind === 'draft') {
    const d = mail.draft(screen.doc);
    return (
      <Page back={back} title="Letter">
        {banner}
        {d ? (
          <Composer key={d.doc} mail={mail} draft={d} onDone={back} chooseContact={() => setScreen({ kind: 'contacts', doc: d.doc })} />
        ) : (
          <Text style={s.muted}>{mail.gone === screen.doc ? 'This draft was discarded on another device.' : 'This draft was sent or discarded.'}</Text>
        )}
      </Page>
    );
  }

  const f = mail.folders;
  const unread = f.inbox.reduce((n, t) => n + t.unread, 0);
  const tabs: [Folder, string][] = [
    ['inbox', unread ? `Inbox ${unread}` : 'Inbox'],
    ['outbox', f.outbox.length ? `Outbox ${f.outbox.length}` : 'Outbox'],
    ['sent', 'Sent'],
    ['drafts', f.drafts.length ? `Drafts ${f.drafts.length}` : 'Drafts'],
  ];
  return (
    <ScrollView style={s.page} contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
      <View style={s.row}>
        <Text accessibilityRole="header" style={s.title}>Mail</Text>
        <View style={{ flex: 1 }} />
        <Btn text="New letter" primary press={async () => openDraft(await mail.newDraft())}>
          <PenSquare size={16} color="white" />
        </Btn>
      </View>
      <Text style={s.muted}>{syncLabel(mail.net)}</Text>
      {banner}
      <NameField mail={mail} />
      <View style={[s.row, { flexWrap: 'wrap' }]}>
        {tabs.map(([id, label]) => (
          <Pressable
            key={id}
            accessibilityRole="tab"
            accessibilityState={{ selected: folder === id }}
            onPress={() => setFolder(id)}
            style={[s.tab, folder === id && s.tabOn]}
          >
            <Text style={[s.buttonText, folder === id && { color: 'white' }]}>{label}</Text>
          </Pressable>
        ))}
      </View>
      {!mail.ready ? (
        <Text style={s.muted}>Opening mail…</Text>
      ) : folder === 'inbox' ? (
        f.inbox.length ? (
          f.inbox.map((t) => <ThreadRow key={t.id} t={t} open={() => setScreen({ kind: 'thread', id: t.id })} />)
        ) : (
          <EmptyState id="mail">Share your address below so people can write to you.</EmptyState>
        )
      ) : folder === 'drafts' ? (
        f.drafts.length ? (
          f.drafts.map((d) => (
            <Row key={d.doc} press={() => openDraft(d.doc)} title={d.to.map((r) => r.name).join(', ') || 'No recipient'} line={d.subject || '(no subject)'} meta={`Edited ${formatTime(d.edited)}`} />
          ))
        ) : (
          <Text style={s.muted}>No drafts. Drafts sync to your other devices as you type.</Text>
        )
      ) : (folder === 'outbox' ? f.outbox : f.sent).length ? (
        (folder === 'outbox' ? f.outbox : f.sent).map((l) => (
          <Row
            key={l.doc}
            press={() => setScreen({ kind: 'thread', id: l.thread })}
            title={`To ${l.to.map((r) => r.name).join(', ')}`}
            line={l.subject || '(no subject)'}
            meta={`${badge(l)} · ${formatTime(l.sentAt)}`}
            metaColor={l.delivery.every((d) => d.state === 'delivered') ? OK : undefined}
          />
        ))
      ) : (
        <Text style={s.muted}>{folder === 'outbox' ? 'Nothing waiting. Every letter has been delivered.' : 'No sent letters yet.'}</Text>
      )}
      <View style={s.panel}>
        <Text style={s.muted}>Your address on this {deviceNoun}</Text>
        <Text selectable style={s.mono}>
          {mail.me}
        </Text>
      </View>
    </ScrollView>
  );
}

function badge(l: Letter) {
  const done = l.delivery.filter((d) => d.state === 'delivered').length;
  if (done === l.delivery.length) return 'Delivered';
  const failed = l.delivery.some((d) => d.state === 'failed');
  return `${failed ? 'Not delivered yet' : 'In the outbox'}${l.delivery.length > 1 ? ` ${done}/${l.delivery.length}` : ''}`;
}

function Page({ back, title, children }: { back: () => void; title: string; children: React.ReactNode }) {
  return (
    <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
      <ScrollView style={s.page} contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
        <View style={s.row}>
          <Btn text="Mail" press={back}>
            <ChevronLeft size={16} color={p.ink} />
          </Btn>
          <Text style={[s.head, { flex: 1 }]} numberOfLines={1}>
            {title}
          </Text>
        </View>
        {children}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function Row({ press, title, line, meta, metaColor, bold }: { press: () => void; title: string; line: string; meta: string; metaColor?: string; bold?: boolean }) {
  return (
    <Pressable accessibilityRole="button" onPress={press} style={({ pressed }) => [s.panel, { opacity: pressed ? 0.7 : 1 }]}>
      <Text style={[s.rowTitle, bold && { fontWeight: '800' }]} numberOfLines={1}>
        {title}
      </Text>
      <Text style={[{ color: p.ink }, bold && { fontWeight: '700' }]} numberOfLines={1}>
        {line}
      </Text>
      <Text style={[s.muted, metaColor ? { color: metaColor } : null]}>{meta}</Text>
    </Pressable>
  );
}

function ThreadRow({ t, open }: { t: Thread; open: () => void }) {
  return (
    <Row
      press={open}
      title={`${t.people.join(', ')}${t.letters.length > 1 ? ` (${t.letters.length})` : ''}`}
      line={t.subject || '(no subject)'}
      meta={formatTime(t.latest.sentAt)}
      bold={t.unread > 0}
    />
  );
}

function NameField({ mail }: { mail: Mail }) {
  const [value, setValue] = useState<string | null>(null);
  return (
    <View style={s.row}>
      <Text style={s.muted}>Your name</Text>
      <TextInput
        style={[s.input, { flex: 1 }]}
        value={value ?? mail.name}
        placeholder="Shown to people you write to"
        maxLength={120}
        onChangeText={setValue}
        onEndEditing={() => {
          if (value !== null && value.trim() !== mail.name) void mail.saveName(value);
          setValue(null);
        }}
      />
    </View>
  );
}

function ThreadView({ mail, thread, onReply }: { mail: Mail; thread: Thread; onReply: (doc: string | undefined) => void }) {
  const name = useNamer(mail);
  useEffect(() => {
    thread.letters.forEach((l) => mail.markRead(l));
  }, [thread, mail]);
  const last = thread.letters[thread.letters.length - 1];
  return (
    <>
      {thread.letters.map((l) => (
        <View key={l.doc} style={s.panel}>
          <Text style={s.rowTitle}>
            {l.box === 'sent' ? 'You' : mail.sender(l).name}{' '}
            <Text style={s.muted}>
              {l.box === 'inbox'
                ? [mail.sender(l).known ? `signs as “${l.fromName}”` : 'not in your contacts', shortAddress(l.from)].join(' · ')
                : `from ${name(l.from)}`}
            </Text>
          </Text>
          <Text style={s.muted}>
            To {l.to.map((r) => `${r.address === mail.me ? 'you' : mail.resolve(r).name} (${shortAddress(r.address)})`).join(', ')} ·{' '}
            {formatTime(l.sentAt)}
          </Text>
          <Text selectable style={s.body}>
            {l.body}
          </Text>
          {l.attachments.length > 0 && <AttachmentList mail={mail} record={l} />}
          {l.box === 'sent' &&
            l.delivery.map((d) => (
              <View key={d.recipient.address}>
                <Text style={[s.muted, d.state === 'delivered' && { color: OK }, d.state === 'failed' && { color: RED }]}>
                  {d.recipient.name}: {deliveryLabel(d.state, l.from, mail.me, name)}
                  {d.state === 'delivered' ? ` · ${formatTime(d.delivered)}` : d.tries ? ` · ${d.tries} ${d.tries === 1 ? 'try' : 'tries'}` : ''}
                </Text>
                {!!d.error && <Text style={{ color: RED }}>{d.error}</Text>}
              </View>
            ))}
          {l.box === 'sent' && l.from === mail.me && l.delivery.some((d) => d.state !== 'delivered') && (
            <Btn text="Retry now" press={() => void mail.retry(l)}>
              <RotateCw size={14} color={p.ink} />
            </Btn>
          )}
        </View>
      ))}
      <Btn text="Reply" primary press={async () => onReply(await mail.reply(last))}>
        <Reply size={16} color="white" />
      </Btn>
    </>
  );
}

function sniffImage(b: Uint8Array) {
  const at = (sig: number[], o = 0) => sig.every((v, i) => b[o + i] === v);
  if (at([0x89, 0x50, 0x4e, 0x47])) return 'image/png';
  if (at([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (at([0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  return null;
}

function AttachmentList({ mail, record }: { mail: Mail; record: Draft | Letter }) {
  const name = useNamer(mail);
  const [preview, setPreview] = useState<{ hash: string; uri: string } | null>(null);
  const open = async (a: Attachment) => {
    try {
      const bytes = await mail.readBytes(a);
      if (!bytes) return;
      const image = sniffImage(bytes);
      if (image && bytes.length <= 2 * 1024 * 1024) setPreview({ hash: a.hash, uri: `data:${image};base64,${toBase64(bytes)}` });
      // Quick Look shows PDFs and documents; the bytes were verified by readBytes.
      else await openInQuickLook(bytes, a.hash, a.name, a.mime).catch(() => Alert.alert(a.name, Platform.OS === 'ios' ? 'Quick Look could not open this file.' : 'No app could open this file.'));
    } catch {
      // The availability line shows why.
    }
  };
  return (
    <View style={{ gap: 6 }}>
      {record.attachments.map((a) => {
        const st = mail.bytes.status(a, record.holders[a.hash] ?? []);
        return (
          <View key={a.hash} style={s.attachment}>
            <Text style={s.rowTitle}>
              {a.name} <Text style={s.muted}>{formatSize(a.size)}</Text>
            </Text>
            <Text style={[s.muted, st.state === 'local' && { color: OK }, st.state === 'unavailable' && { color: RED }]}>{describe(st, name)}</Text>
            <View style={s.row}>
              {st.state === 'local' ? (
                <Btn text="Open" press={() => void open(a)} />
              ) : st.state === 'peer' || (st.state === 'unavailable' && st.holders.length) ? (
                <Btn text={st.state === 'peer' ? 'Get it' : 'Try again'} press={() => void mail.download(record, a)} />
              ) : null}
              {'sent' in record && !record.sent && (
                <Btn text="Remove" press={() => void mail.detach(record.doc, a.hash)}>
                  <X size={14} color={p.ink} />
                </Btn>
              )}
            </View>
            {preview?.hash === a.hash && <Image source={{ uri: preview.uri }} style={s.preview} resizeMode="contain" accessibilityLabel={a.name} />}
          </View>
        );
      })}
    </View>
  );
}

function Composer({ mail, draft, onDone, chooseContact }: { mail: Mail; draft: Draft; onDone: () => void; chooseContact: () => void }) {
  const doc = draft.doc;
  useEffect(() => {
    mail.setOpenDraft(doc);
    return () => {
      mail.setOpenDraft(null);
      void mail.flushPending();
    };
  }, [doc]); // eslint-disable-line react-hooks/exhaustive-deps
  const writeSubject = useCallback((b: string, a: string) => mail.editText(doc, C.subject, b, a), [doc]); // eslint-disable-line react-hooks/exhaustive-deps
  const writeBody = useCallback((b: string, a: string) => mail.editText(doc, C.body, b, a), [doc]); // eslint-disable-line react-hooks/exhaustive-deps
  const [subject, setSubject] = useSharedText(draft.subject, writeSubject);
  const [body, setBody] = useSharedText(draft.body, writeBody);
  const [picking, setPicking] = useState<'people' | 'files' | null>(null);
  const [sending, setSending] = useState(false);
  // The shell's picker opens as a sheet over Mail, so this draft stays open underneath.
  const chooseFile = async () => {
    try {
      const asset = await pickAsset(mail.workspace, { title: 'Attach a file' });
      if (asset) await mail.attach(doc, asset);
    } catch (e) {
      mail.workspace.report((e as Error).message);
    }
  };
  // A file from the Files app (On My iPhone, iCloud Drive, other providers).
  const attachLocal = async () => {
    try {
      const chosen = await chooseLocalFile();
      if (!chosen) return;
      if ('problem' in chosen) mail.workspace.report(chosen.problem);
      else await mail.attachBytes(doc, chosen.bytes, chosen.name, chosen.mime);
    } catch {
      mail.workspace.report('Could not open the Files picker.');
    }
  };
  const problems = mail.problemsFor(draft);
  const all = pickerList(draft.to, mail.people.picked, mail.people.known, mail.people.examples);
  return (
    <>
      <Text style={s.muted}>To</Text>
      {draft.to.map((stored) => {
        const r = mail.resolve(stored);
        return (
          <View key={r.address} style={[s.chip, r.contact.startsWith('example:') && { borderStyle: 'dashed' }, r.stale && { borderColor: RED }]}>
            <View style={{ flex: 1 }}>
              <Text style={s.rowTitle}>{r.name}</Text>
              <Text style={s.muted}>{[r.cardDetail, detail(r, all)].filter(Boolean).join(' · ')}</Text>
              {r.stale && <Text style={{ color: RED }}>No longer on this contact card</Text>}
            </View>
            <Btn text="Remove" press={() => void mail.removeRecipient(doc, r.address)} />
          </View>
        );
      })}
      <View style={[s.row, { flexWrap: 'wrap' }]}>
        <Btn text="Choose from Contacts" press={chooseContact} />
        <Btn text={picking === 'people' ? 'Close' : 'Other'} press={() => setPicking(picking === 'people' ? null : 'people')} />
      </View>
      {picking === 'people' && <PeoplePicker mail={mail} draft={draft} all={all} />}
      <TextInput style={s.input} value={subject} placeholder="Subject" maxLength={300} onChangeText={setSubject} accessibilityLabel="Subject" />
      <TextInput
        style={[s.input, { minHeight: 180, textAlignVertical: 'top' }]}
        multiline
        value={body}
        placeholder="Write your letter. It saves as you type."
        onChangeText={setBody}
        accessibilityLabel="Letter"
      />
      {draft.attachments.length > 0 && <AttachmentList mail={mail} record={draft} />}
      <View style={[s.row, { flexWrap: 'wrap' }]}>
        <Btn text="Attach file" press={() => void attachLocal()} />
        <Btn text="Choose from Drive/Photos" press={() => void chooseFile()} />
        <Btn text="Your Drive and Photos files" press={() => setPicking(picking === 'files' ? null : 'files')} />
        <Btn text="Example file" press={() => void mail.attachExample(doc)} />
      </View>
      {picking === 'files' && <FilePicker mail={mail} draft={draft} />}
      {problems.map((x) => (
        <Text key={x} style={{ color: RED }}>
          {x}
        </Text>
      ))}
      <View style={s.row}>
        <Btn
          text={sending ? 'Sending…' : 'Send'}
          primary
          disabled={!!problems.length || sending}
          press={async () => {
            setSending(true);
            const id = await mail.send(draft);
            setSending(false);
            if (id) onDone();
          }}
        >
          <Send size={16} color="white" />
        </Btn>
        <Btn
          text="Discard"
          press={async () => {
            await mail.discard(doc);
            onDone();
          }}
        >
          <Trash2 size={14} color={p.ink} />
        </Btn>
      </View>
      <Text style={s.muted}>Send puts the letter in this {deviceNoun}’s outbox. It goes when the recipient is in reach, once.</Text>
    </>
  );
}

function PeoplePicker({ mail, draft, all }: { mail: Mail; draft: Draft; all: Recipient[] }) {
  const [address, setAddress] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const chosen = new Set(draft.to.map((r) => r.address));
  const groups: [string, Recipient[]][] = [
    ['Chosen in Contacts', mail.people.picked],
    ['People you have written with', mail.people.known],
    ...(mail.people.examples.length ? [['Examples (not real devices)', mail.people.examples] as [string, Recipient[]]] : []),
  ];
  return (
    <View style={s.panel}>
      {groups.map(([title, list]) => (
        <View key={title} style={{ gap: 6 }}>
          <Text style={s.muted}>{title}</Text>
          {!list.length && <Text style={s.muted}>{title === 'Chosen in Contacts' ? 'People handed over from the Contacts app appear here.' : 'Nobody yet.'}</Text>}
          {list.map((r) => (
            <Pressable
              key={r.address}
              accessibilityRole="button"
              disabled={chosen.has(r.address)}
              onPress={() => void mail.addRecipient(draft.doc, r)}
              style={[s.chip, chosen.has(r.address) && { opacity: 0.4 }]}
            >
              <View>
                <Text style={s.rowTitle}>{r.name}</Text>
                <Text style={s.muted}>{detail(r, all)}</Text>
              </View>
            </Pressable>
          ))}
        </View>
      ))}
      <TextInput style={s.input} placeholder="off1… device address" autoCapitalize="none" autoCorrect={false} value={address} onChangeText={setAddress} />
      <TextInput style={s.input} placeholder="Name" value={name} maxLength={120} onChangeText={setName} />
      <Btn
        text="Add address"
        press={() => {
          try {
            void mail.addRecipient(draft.doc, fromTyped(address, name));
            setAddress('');
            setName('');
            setError('');
          } catch (e) {
            setError((e as Error).message);
          }
        }}
      />
      {!!error && <Text style={{ color: RED }}>{error}</Text>}
    </View>
  );
}

function FilePicker({ mail, draft }: { mail: Mail; draft: Draft }) {
  const [files, setFiles] = useState<Source[] | null>(null);
  useEffect(() => {
    let active = true;
    void mail.loadFiles().then((f) => active && setFiles(f));
    return () => {
      active = false;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const attached = useMemo(() => new Set(draft.attachments.map((a) => a.hash)), [draft.attachments]);
  const offered = mail.offered.map((asset) => ({ asset, app: 'shared' as const, holders: [asset.holder] }));
  const list = [...offered, ...(files ?? [])].filter((x, i, all) => all.findIndex((y) => y.asset.hash === x.asset.hash) === i);
  return (
    <View style={s.panel}>
      <Text style={s.muted}>Files from Drive and Photos</Text>
      {files === null ? (
        <Text style={s.muted}>Looking for files…</Text>
      ) : !list.length ? (
        <Text style={s.muted}>No files yet. Add some in Drive or Photos.</Text>
      ) : (
        list.map((x) => (
          <Pressable
            key={x.asset.hash}
            accessibilityRole="button"
            disabled={attached.has(x.asset.hash)}
            onPress={() => void mail.attach(draft.doc, x.asset, x.holders)}
            style={[s.chip, attached.has(x.asset.hash) && { opacity: 0.4 }]}
          >
            <View>
              <Text style={s.rowTitle}>{x.asset.name}</Text>
              <Text style={s.muted}>
                {x.app === 'shared' ? 'Shared from another app' : x.app === 'drive' ? 'Drive' : 'Photos'} · {formatSize(x.asset.size)}
              </Text>
            </View>
          </Pressable>
        ))
      )}
    </View>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: p.paper },
  content: { padding: 16, gap: 12, paddingBottom: 60 },
  title: { fontSize: 28, fontWeight: '700', color: p.ink },
  head: { fontSize: 18, fontWeight: '700', color: p.ink },
  muted: { color: p.muted, fontSize: 13 },
  mono: { fontFamily: 'Menlo', fontSize: 12, color: p.ink },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  panel: { backgroundColor: 'white', borderColor: p.rule, borderWidth: 1, borderRadius: 12, padding: 12, gap: 6 },
  banner: { backgroundColor: '#fbeceb', borderColor: '#e8b4b3', borderWidth: 1, borderRadius: 10, padding: 10, gap: 2 },
  button: {
    justifyContent: 'center',
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 6,
    borderWidth: 1,
    borderColor: p.rule,
    borderRadius: 10,
    paddingVertical: 8,
    paddingHorizontal: 12,
    backgroundColor: 'white',
  },
  primary: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    backgroundColor: RED,
    borderColor: RED,
  },
  buttonText: { color: p.ink, fontWeight: '600' },
  tab: { borderWidth: 1, borderColor: p.rule, borderRadius: 16, paddingVertical: 6, paddingHorizontal: 12, backgroundColor: 'white' },
  tabOn: { backgroundColor: RED, borderColor: RED },
  rowTitle: { color: p.ink, fontWeight: '700' },
  body: { color: p.ink, fontSize: 16, lineHeight: 22, marginVertical: 6 },
  input: { borderWidth: 1, borderColor: p.rule, borderRadius: 10, padding: 10, backgroundColor: 'white', color: p.ink, fontSize: 16 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderColor: p.rule, borderRadius: 10, padding: 8, backgroundColor: 'white' },
  attachment: { borderWidth: 1, borderColor: p.rule, borderRadius: 10, padding: 8, gap: 4 },
  preview: { width: '100%', height: 220, borderRadius: 8 },
});
