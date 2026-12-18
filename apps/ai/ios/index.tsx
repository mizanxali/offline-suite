import { EmptyState } from '@suite/ui/mobile';
import { useEffect, useMemo, useState } from 'react';
import {
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  ClipboardList,
  FileText,
  ListChecks,
  MessageCircleQuestion,
  Sparkles,
  StickyNote,
  X,
} from 'lucide-react-native';
import type { AppProps, Workspace } from '@suite/workspace';
import { palette as p, short } from '@suite/ui';
import {
  MAX_QUESTION,
  MAX_TEXT_BYTES,
  byteLength,
  kinds,
  relativeTime,
  seconds,
  type Job,
  type Kind,
} from '../shared/schema';
import { problem } from '../shared/jobs';
import { holdSelection, sourceKindOf, takeSelection, type Selection, type Source } from '../shared/sources';
import { sourceChanged, stateLabel, useAI, type Where } from '../shared/useAI';
import { deviceNoun } from '@suite/ui/native';

const AI = '#8057bb';
const kindIcon = { summarize: Sparkles, actions: ListChecks, ask: MessageCircleQuestion } as const;
type Picked =
  | { from: 'source'; source: Source }
  | { from: 'handoff'; selection: Selection }
  | { from: 'paste' };

export default function AIPhone({ workspace, onClose }: AppProps) {
  const ai = useAI(workspace);
  if (!ai.space)
    return (
      <View style={s.page}>
        <View style={[s.panel, { margin: 18 }]}>
          <Text style={s.head}>Link this {deviceNoun} first</Text>
          <Text style={s.muted}>
            AI keeps requests and answers in the workspace you share with your Mac, which runs the
            model. Open Devices and scan the Mac’s link code, then come back.
          </Text>
          <Btn text="Back" press={onClose} />
        </View>
      </View>
    );
  return <Main w={workspace} ai={ai} />;
}

function Btn({
  text,
  press,
  disabled,
  quiet,
  children,
}: {
  text?: string;
  press: () => void;
  disabled?: boolean;
  quiet?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={text}
      disabled={disabled}
      onPress={press}
      hitSlop={6}
      style={({ pressed }) => [quiet ? s.quiet : s.button, { opacity: disabled ? 0.45 : pressed ? 0.7 : 1 }]}
    >
      {children}
      {text !== undefined && !children && <Text style={quiet ? s.quietText : s.buttonText}>{text}</Text>}
    </Pressable>
  );
}

function Main({ w, ai }: { w: Workspace; ai: ReturnType<typeof useAI> }) {
  const [picked, setPicked] = useState<Picked | null>(null);
  const [query, setQuery] = useState('');
  const [pasted, setPasted] = useState('');
  const [range, setRange] = useState<[number, number]>([0, 0]);
  const [kind, setKind] = useState<Kind>('summarize');
  const [question, setQuestion] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const sources = ai.sources;

  useEffect(() => {
    const take = (sel: Selection | null) => {
      if (!sel) return;
      setPicked({ from: 'handoff', selection: sel });
      setRange([0, 0]);
    };
    take(takeSelection());
    return w.onIntegration((e) => {
      holdSelection(e);
      take(takeSelection());
    });
  }, [w]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (sources ?? []).filter((x) => !q || x.title.toLowerCase().includes(q) || x.text.toLowerCase().includes(q));
  }, [sources, query]);

  const shown =
    picked?.from === 'source' ? picked.source.text : picked?.from === 'handoff' ? picked.selection.text : pasted;
  const handoffTitle =
    picked?.from === 'handoff'
      ? sources?.find((x) => x.id === picked.selection.sourceId)?.title ?? 'Shared selection'
      : '';
  const selected = range[1] > range[0] ? shown.slice(range[0], range[1]) : '';
  const text = selected || shown;
  const size = byteLength(text);
  const draft = {
    kind,
    text,
    question,
    source:
      picked?.from === 'source'
        ? picked.source.kind
        : picked?.from === 'handoff'
          ? sourceKindOf(picked.selection.sourceId)
          : ('text' as const),
    sourceId: picked?.from === 'source' ? picked.source.id : picked?.from === 'handoff' ? picked.selection.sourceId : '',
    title: picked?.from === 'source' ? picked.source.title : handoffTitle,
    revision:
      picked?.from === 'source' ? picked.source.revision : picked?.from === 'handoff' ? picked.selection.revision : '',
  };
  const invalid = picked ? problem(draft) : 'Choose a note or document first.';
  const choose = (next: Picked | null) => {
    setPicked(next);
    setRange([0, 0]);
    setError('');
  };
  const send = async () => {
    if (busy) return;
    if (invalid) return setError(invalid);
    setBusy(true);
    const bad = await ai.ask(draft);
    setBusy(false);
    setError(bad ?? '');
    if (!bad) {
      setQuestion('');
      if (picked?.from === 'paste') setPasted('');
    }
  };

  return (
    <KeyboardAvoidingView behavior="padding" style={s.page}>
      <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
        <Text accessibilityRole="header" style={s.title}>AI</Text>
        <WhereBadge where={ai.where} />

        <View style={s.panel}>
          <View style={s.chips}>
            <Tab on={picked?.from !== 'paste'} text="Notes and docs" press={() => picked?.from === 'paste' && choose(null)} />
            <Tab on={picked?.from === 'paste'} text="Paste text" press={() => choose({ from: 'paste' })} />
          </View>

          {picked?.from === 'paste' ? (
            <TextInput
              style={[s.input, s.area]}
              multiline
              placeholder="Paste or type the text you want help with."
              placeholderTextColor={p.muted}
              value={pasted}
              onChangeText={setPasted}
              onSelectionChange={(e) => setRange([e.nativeEvent.selection.start, e.nativeEvent.selection.end])}
            />
          ) : picked ? (
            <View style={{ gap: 6 }}>
              <View style={s.row}>
                <SourceIcon kind={picked.from === 'source' ? picked.source.kind : sourceKindOf(picked.selection.sourceId)} />
                <Text style={[s.head, { flex: 1 }]} numberOfLines={1}>
                  {picked.from === 'source' ? picked.source.title : handoffTitle}
                </Text>
                <Btn quiet press={() => choose(null)}>
                  <X size={18} color={p.muted} />
                </Btn>
              </View>
              {picked.from === 'handoff' && (
                <Text style={s.muted}>
                  Selection shared from {picked.selection.sourceId.startsWith('keep.') ? 'Keep' : 'Docs'}
                </Text>
              )}
              {picked.from === 'source' && picked.source.missing > 0 && (
                <Text style={s.banner}>Part of this document has not arrived on this {deviceNoun} yet.</Text>
              )}
              {/* Read-only, but still selectable: a selection sends only that part. */}
              <TextInput
                style={[s.input, s.area, { backgroundColor: '#fbfaf7' }]}
                multiline
                editable={false}
                scrollEnabled
                value={shown}
                onSelectionChange={(e) => setRange([e.nativeEvent.selection.start, e.nativeEvent.selection.end])}
              />
            </View>
          ) : (
            <View style={{ gap: 4 }}>
              <TextInput
                style={s.input}
                placeholder="Search notes and docs"
                placeholderTextColor={p.muted}
                value={query}
                onChangeText={setQuery}
                clearButtonMode="while-editing"
              />
              {sources === null && <Text style={s.muted}>Loading…</Text>}
              {sources?.length === 0 && (
                <EmptyState id="ai" compact>Choose Paste text, or write a note in Keep or a document in Docs.</EmptyState>
              )}
              {!!sources?.length && !visible.length && (
                <Text style={s.muted} accessibilityLiveRegion="polite">No matching notes or documents.</Text>
              )}
              {visible.slice(0, 50).map((x) => (
                <Pressable
                  key={x.id}
                  accessibilityRole="button"
                  onPress={() => choose({ from: 'source', source: x })}
                  style={({ pressed }) => [s.source, pressed && { backgroundColor: '#f3eefa' }]}
                >
                  <SourceIcon kind={x.kind} />
                  <View style={{ flex: 1 }}>
                    <Text style={s.sourceTitle} numberOfLines={1}>
                      {x.title}
                    </Text>
                    <Text style={s.muted} numberOfLines={1}>
                      {x.text.trim().slice(0, 120) || 'Empty'}
                    </Text>
                  </View>
                </Pressable>
              ))}
            </View>
          )}

          {picked && (
            <>
              <View style={s.row}>
                <Text style={[s.small, { flex: 1 }]}>
                  {selected ? 'Sending your selection' : 'Sending the whole text'}
                </Text>
                <Text style={[s.small, size > MAX_TEXT_BYTES && { color: '#b3261e', fontWeight: '600' }]}>
                  {(size / 1024).toFixed(1)} of {MAX_TEXT_BYTES / 1024} KB
                </Text>
              </View>
              <View style={s.chips}>
                {(Object.keys(kinds) as Kind[]).map((k) => (
                  <Tab key={k} on={kind === k} text={kinds[k].label} press={() => setKind(k)} />
                ))}
              </View>
              {kind === 'ask' && (
                <TextInput
                  style={s.input}
                  placeholder="Ask a question about this text"
                  placeholderTextColor={p.muted}
                  maxLength={MAX_QUESTION}
                  value={question}
                  onChangeText={setQuestion}
                  returnKeyType="send"
                  onSubmitEditing={send}
                />
              )}
              {!!error && <Text style={s.error}>{error}</Text>}
              <Btn
                text={busy ? 'Saving…' : kinds[kind].label + ' on Mac'}
                press={send}
                disabled={busy || !!invalid}
              />
            </>
          )}
        </View>

        <Text style={s.head}>Answers</Text>
        {ai.loaded && !ai.jobs.length && (
          <Text style={s.muted}>
            Choose a note, then ask for a summary. Your Mac answers, even when it is out of reach now: the
            request waits here and goes when the devices reconnect.
          </Text>
        )}
        {ai.jobs.map((job) => (
          <JobCard
            key={job.doc + job.request!.job}
            job={job}
            me={ai.snap.address}
            where={ai.where}
            changed={sourceChanged(job, ai.revisions)}
            onCancel={() => ai.stop(job)}
            onRemove={() => ai.remove(job)}
          />
        ))}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function Tab({ on, text, press }: { on: boolean; text: string; press: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: on }}
      onPress={press}
      style={[s.tab, on && s.tabOn]}
    >
      <Text style={[s.tabText, on && { color: 'white' }]}>{text}</Text>
    </Pressable>
  );
}

function SourceIcon({ kind }: { kind: string }) {
  const Icon = kind === 'keep' ? StickyNote : kind === 'docs' ? FileText : ClipboardList;
  return <Icon size={18} color={AI} />;
}

const dot = { here: '#1d8a5a', reachable: '#1d8a5a', away: '#c9860a', unavailable: '#c7433b', none: '#9a9fa8' };
function WhereBadge({ where }: { where: Where }) {
  return (
    <View style={s.where} accessibilityRole="text">
      <View style={[s.dot, { backgroundColor: dot[where.state] }]} />
      <Text style={[s.small, { flex: 1 }]}>{where.text}</Text>
    </View>
  );
}

function JobCard({
  job,
  me,
  where,
  changed,
  onCancel,
  onRemove,
}: {
  job: Job;
  me: string;
  where: Where;
  changed: boolean | null;
  onCancel: () => void;
  onRemove: () => void;
}) {
  const r = job.request!;
  const res = job.result;
  const [showText, setShowText] = useState(false);
  const Icon = kindIcon[r.kind];
  const waiting = job.state === 'queued' || job.state === 'running';
  const ranOn = res?.worker ? (res.worker === me ? 'this device' : 'Mac ' + short(res.worker)) : '';
  return (
    <View style={[s.panel, waiting && { borderStyle: 'dashed' }]}>
      <View style={s.row}>
        <Icon size={18} color={AI} />
        <Text style={[s.sourceTitle, { flex: 1 }]} numberOfLines={1}>
          {kinds[r.kind].verb} · {r.title || (r.source === 'text' ? 'Pasted text' : 'Untitled')}
        </Text>
        <Text style={[s.chip, job.state === 'done' && s.chipDone, job.state === 'failed' && s.chipFailed]}>
          {stateLabel(job, where)}
        </Text>
      </View>
      {r.kind === 'ask' && <Text style={[s.body, { fontStyle: 'italic' }]}>“{r.question}”</Text>}
      {job.state === 'done' && (
        <Text selectable style={s.body}>
          {res!.output}
        </Text>
      )}
      {job.state === 'failed' && <Text style={s.error}>{res!.error}</Text>}
      {changed && (
        <Text style={s.banner}>The source changed after this request. The answer is about the earlier version.</Text>
      )}
      <Text style={s.small}>
        {relativeTime(r.created)}
        {r.from && r.from !== me ? ' · asked on ' + short(r.from) : ''}
        {ranOn && ' · ran on ' + ranOn + (res?.model ? ' · ' + res.model : '')}
        {res && seconds(res) && ' · ' + seconds(res)}
      </Text>
      {showText && (
        <Text selectable style={[s.small, { maxHeight: 200 }]}>
          {r.text}
        </Text>
      )}
      <View style={[s.row, { justifyContent: 'flex-end' }]}>
        <Btn quiet text={showText ? 'Hide text sent' : 'Text sent'} press={() => setShowText(!showText)} />
        {waiting ? <Btn quiet text="Cancel" press={onCancel} /> : <Btn quiet text="Remove" press={onRemove} />}
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: p.paper },
  content: { padding: 18, gap: 12, paddingBottom: 60 },
  title: { fontWeight: '700', color: p.ink, fontSize: 32, letterSpacing: -1 },
  head: { fontWeight: '600', fontSize: 19, color: p.ink },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  muted: { color: p.muted, fontSize: 14 },
  small: { color: p.muted, fontSize: 13 },
  body: { fontSize: 16, lineHeight: 22, color: p.ink },
  error: { color: '#b3261e', fontSize: 14 },
  panel: { backgroundColor: 'white', padding: 14, borderRadius: 16, gap: 10, borderColor: p.rule, borderWidth: 1 },
  input: {
    color: p.ink,
    fontSize: 16,
    padding: 11,
    borderWidth: 1,
    borderRadius: 12,
    borderColor: p.rule,
    backgroundColor: 'white',
  },
  area: { minHeight: 160, maxHeight: 300, textAlignVertical: 'top' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  tab: {
    paddingVertical: 7,
    paddingHorizontal: 14,
    borderRadius: 99,
    borderWidth: 1,
    borderColor: p.rule,
    backgroundColor: 'white',
  },
  tabOn: { backgroundColor: AI, borderColor: AI },
  tabText: { color: p.ink, fontWeight: '500' },
  source: { flexDirection: 'row', gap: 10, alignItems: 'center', paddingVertical: 9, paddingHorizontal: 6, borderRadius: 10 },
  sourceTitle: { fontWeight: '600', fontSize: 16, color: p.ink },
  where: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: 'white',
    borderColor: p.rule,
    borderWidth: 1,
    borderRadius: 14,
    paddingVertical: 8,
    paddingHorizontal: 12,
  },
  dot: { width: 8, height: 8, borderRadius: 4 },
  banner: {
    backgroundColor: '#fff4d6',
    color: '#5c4300',
    fontSize: 13,
    padding: 8,
    borderRadius: 10,
    overflow: 'hidden',
  },
  chip: {
    fontSize: 12,
    color: p.muted,
    backgroundColor: '#eeeff2',
    borderRadius: 99,
    paddingVertical: 3,
    paddingHorizontal: 9,
    overflow: 'hidden',
  },
  chipDone: { backgroundColor: '#e4f4ea', color: '#17683f' },
  chipFailed: { backgroundColor: '#fbe9e7', color: '#b3261e' },
  button: {
    justifyContent: 'center',
    minHeight: 44,
    backgroundColor: AI,
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: 12,
    alignItems: 'center',
  },
  buttonText: { color: 'white', fontWeight: '600', fontSize: 16 },
  quiet: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    paddingVertical: 6,
    paddingHorizontal: 8,
  },
  quietText: { color: AI, fontWeight: '600', fontSize: 15 },
});
