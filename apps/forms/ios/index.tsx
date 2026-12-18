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
import { ChevronLeft, Square, SquareCheck } from 'lucide-react-native';
import type { AppProps, Workspace } from '@suite/workspace';
import { palette as p, useWorkspace } from '@suite/ui';
import { describeSubmission, summarize, type QuestionSummary } from '../shared/forms';
import { displayTitle, KINDS, LIMITS, type Form } from '../shared/schema';
import { syncLabel, useFill, useForms, useSubmissions, when, type FormsState } from '../shared/useForms';
import { deviceNoun } from '@suite/ui/native';

// iPhone screen. The phone is the main place people fill in forms, so it
// offers filling in and results. Building and editing forms is on the Mac.

const ACCENT = '#864db8';

export default function FormsPhone({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <View style={s.page}>
        <View style={[s.panel, { margin: 18 }]}>
          <Text style={s.head}>Link this {deviceNoun} first</Text>
          <Text style={s.muted}>
            Forms live in the workspace you share with your Mac. Open Devices and scan the Mac’s link code, then
            come back.
          </Text>
          <Btn text="Back" press={onClose} />
        </View>
      </View>
    );
  return <Home key={state.space} w={workspace} space={state.space} />;
}

function Btn({
  text,
  press,
  disabled,
  quiet,
}: {
  text: string;
  press: () => void;
  disabled?: boolean;
  quiet?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={text}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={press}
      hitSlop={6}
      style={({ pressed }) => [quiet ? s.quiet : s.button, { opacity: disabled ? 0.45 : pressed ? 0.7 : 1 }]}
    >
      <Text style={quiet ? s.quietText : s.buttonText}>{text}</Text>
    </Pressable>
  );
}

function Home({ w, space }: { w: Workspace; space: string }) {
  const forms = useForms(w, space);
  const state = useWorkspace(w);
  const [open, setOpen] = useState<string | null>(null);
  const form = forms.get(open);
  useEffect(() => {
    if (open && forms.ready && !form) setOpen(null);
  }, [open, form, forms.ready]);

  if (form) return <FormScreen w={w} space={space} form={form} forms={forms} back={() => setOpen(null)} />;
  return (
    <ScrollView style={s.page} contentContainerStyle={s.content}>
      <Text style={s.title}>Forms</Text>
      <Text style={s.muted}>{syncLabel(state)}</Text>
      {forms.ready && !forms.forms.length && (
        <View style={s.panel}>
          <Text style={s.head}>No forms yet</Text>
          <Text style={s.muted}>Create a form on your Mac. It appears here once the devices connect.</Text>
        </View>
      )}
      {forms.forms.map((f) => {
        const n = forms.countFor(f.id);
        return (
          <Pressable
            key={f.doc}
            accessibilityRole="button"
            onPress={() => setOpen(f.doc)}
            style={({ pressed }) => [s.panel, { opacity: pressed ? 0.7 : 1 }]}
          >
            <Text style={s.question}>{displayTitle(f)}</Text>
            <Text style={s.muted}>
              {f.questions.length} {f.questions.length === 1 ? 'question' : 'questions'} · {n}{' '}
              {n === 1 ? 'response' : 'responses'} · v{f.version}
            </Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

function FormScreen({
  w,
  space,
  form,
  forms,
  back,
}: {
  w: Workspace;
  space: string;
  form: Form;
  forms: FormsState;
  back: () => void;
}) {
  const [tab, setTab] = useState<'fill' | 'results'>('fill');
  return (
    <KeyboardAvoidingView style={s.page} behavior="padding">
      <View style={s.topBar}>
        <Pressable accessibilityRole="button" accessibilityLabel="All forms" onPress={back} hitSlop={8} style={s.back}>
          <ChevronLeft size={22} color={ACCENT} />
          <Text style={s.quietText}>Forms</Text>
        </Pressable>
        <View style={s.tabs}>
          {(['fill', 'results'] as const).map((t) => (
            <Pressable
              key={t}
              accessibilityRole="tab"
              accessibilityState={{ selected: tab === t }}
              onPress={() => setTab(t)}
              style={[s.tab, tab === t && s.tabOn]}
            >
              <Text style={[s.tabText, tab === t && { color: 'white' }]}>
                {t === 'fill' ? 'Fill in' : `Results (${forms.countFor(form.id)})`}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>
      {tab === 'fill' ? (
        <Fill key={form.doc} w={w} space={space} form={form} results={() => setTab('results')} />
      ) : (
        <Results form={form} forms={forms} />
      )}
    </KeyboardAvoidingView>
  );
}

function Fill({ w, space, form, results }: { w: Workspace; space: string; form: Form; results: () => void }) {
  const fill = useFill(w, space, form);
  const state = useWorkspace(w);
  if (fill.status === 'done')
    return (
      <ScrollView contentContainerStyle={s.content}>
        <View style={s.panel}>
          <Text style={s.head}>Response recorded</Text>
          <Text style={s.muted}>
            Saved on this {deviceNoun} against version {fill.submittedVersion}. {syncLabel(state)}. It is counted once,
            however many times it syncs.
          </Text>
          <Btn text="Submit another response" press={fill.another} />
          <Btn text="See results" quiet press={results} />
        </View>
      </ScrollView>
    );
  return (
    <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
      <View style={s.panel}>
        <Text style={s.formTitle}>{displayTitle(form)}</Text>
        {!!form.description && <Text style={s.muted}>{form.description}</Text>}
      </View>
      {form.questions.map((q) => {
        const v = fill.values[q.id];
        const err = fill.errors[q.id];
        return (
          <View key={q.id} style={[s.panel, !!err && { borderColor: '#e0a29d' }]}>
            <Text style={s.question}>
              {q.title}
              {q.required && <Text style={{ color: '#b3261e' }}> *</Text>}
            </Text>
            {q.kind === 'short' && (
              <TextInput
                style={s.input}
                accessibilityLabel={q.title}
                placeholder="Your answer"
                placeholderTextColor="#8a9a96"
                maxLength={LIMITS.text}
                value={typeof v === 'string' ? v : ''}
                onChangeText={(t) => fill.set(q.id, t)}
              />
            )}
            {q.kind === 'choice' &&
              q.options.map((o) => {
                const on = v === o;
                return (
                  <Pressable
                    key={o}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: on }}
                    onPress={() => fill.set(q.id, on && !q.required ? '' : o)}
                    style={s.option}
                  >
                    <View style={[s.radio, on && { borderColor: ACCENT }]}>
                      {on && <View style={s.radioDot} />}
                    </View>
                    <Text style={s.optionText}>{o}</Text>
                  </Pressable>
                );
              })}
            {q.kind === 'checkbox' &&
              q.options.map((o) => {
                const on = Array.isArray(v) && v.includes(o);
                return (
                  <Pressable
                    key={o}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: on }}
                    onPress={() => fill.toggle(q.id, o)}
                    style={s.option}
                  >
                    {on ? <SquareCheck size={22} color={ACCENT} /> : <Square size={22} color="#9aa9a5" />}
                    <Text style={s.optionText}>{o}</Text>
                  </Pressable>
                );
              })}
            {!!err && <Text style={s.error}>{err}</Text>}
          </View>
        );
      })}
      {fill.status === 'failed' && (
        <View style={s.banner}>
          <Text style={s.bannerText}>Not saved. Trying again cannot create a duplicate.</Text>
        </View>
      )}
      <Btn
        text={fill.status === 'saving' ? 'Submitting…' : fill.status === 'failed' ? 'Try again' : 'Submit'}
        disabled={fill.status === 'saving' || !form.questions.length}
        press={() => void fill.submit()}
      />
      <Text style={[s.muted, { textAlign: 'center' }]}>
        Works offline. Your answers go to version {form.version}.
      </Text>
    </ScrollView>
  );
}

function Results({ form, forms }: { form: Form; forms: FormsState }) {
  const subs = useSubmissions(forms, form);
  const summary = useMemo(() => summarize(form, subs), [form, subs]);
  const recent = useMemo(() => [...subs].reverse().slice(0, 10), [subs]);
  return (
    <ScrollView contentContainerStyle={s.content}>
      <View style={s.panel}>
        <Text style={s.formTitle}>{displayTitle(form)}</Text>
        <Text style={s.total}>
          {summary.total} {summary.total === 1 ? 'response' : 'responses'}
        </Text>
        {!!summary.versions.length && (
          <Text style={s.muted}>{summary.versions.map((v) => `${v.count} on v${v.version}`).join(' · ')}</Text>
        )}
      </View>
      {summary.questions.map((q) => (
        <QuestionResult key={q.id} q={q} total={summary.total} />
      ))}
      {recent.length > 0 && <Text style={s.head}>Latest responses</Text>}
      {recent.map((sub) => (
        <View key={sub.submissionId} style={s.panel}>
          <Text style={s.muted}>
            {when(sub.submittedAt)} · v{sub.version}
            {sub.version !== form.version ? ' (earlier version)' : ''}
          </Text>
          {describeSubmission(form, sub).map((r) => (
            <View key={r.id}>
              <Text style={s.small}>
                {r.title}
                {r.removed ? ' (removed later)' : ''}
              </Text>
              <Text style={[s.optionText, r.answer === null && { color: p.muted }]}>{r.answer ?? 'No answer'}</Text>
            </View>
          ))}
        </View>
      ))}
    </ScrollView>
  );
}

function QuestionResult({ q, total }: { q: QuestionSummary; total: number }) {
  const max = Math.max(1, ...q.options.map((o) => o.count));
  return (
    <View style={s.panel}>
      <Text style={s.question}>{q.title}</Text>
      <Text style={s.small}>
        {q.removed ? 'Removed question · ' : ''}
        {q.answered} of {total} answered · {KINDS[q.kind]}
      </Text>
      {q.kind === 'short'
        ? [...q.texts]
            .reverse()
            .slice(0, 6)
            .map((t) => (
              <Text key={t.submissionId} style={s.optionText}>
                “{t.text}”
              </Text>
            ))
        : q.options.map((o) => (
            <View key={o.label} style={{ gap: 3 }}>
              <View style={s.row}>
                <Text style={[s.optionText, { flex: 1 }]} numberOfLines={1}>
                  {o.label}
                  {!o.current ? ' (no longer offered)' : ''}
                </Text>
                <Text style={s.count}>{o.count}</Text>
              </View>
              <View style={s.track}>
                <View style={[s.fill, { width: `${(o.count / max) * 100}%` }]} />
              </View>
            </View>
          ))}
    </View>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: p.paper },
  content: { padding: 18, gap: 12, paddingBottom: 60 },
  title: { fontWeight: '700', color: p.ink, fontSize: 32, letterSpacing: -1 },
  head: { fontWeight: '600', fontSize: 19, color: p.ink },
  formTitle: { fontWeight: '700', fontSize: 22, color: p.ink },
  question: { fontWeight: '600', fontSize: 17, color: p.ink },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  muted: { color: p.muted, fontSize: 14 },
  small: { color: p.muted, fontSize: 13 },
  total: { fontSize: 28, fontWeight: '700', color: ACCENT },
  panel: { backgroundColor: 'white', padding: 14, borderRadius: 16, gap: 8, borderColor: p.rule, borderWidth: 1 },
  input: {
    color: p.ink,
    fontSize: 16,
    padding: 11,
    borderWidth: 1,
    borderRadius: 12,
    borderColor: p.rule,
    backgroundColor: 'white',
  },
  option: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 44 },
  optionText: { fontSize: 16, color: p.ink, flexShrink: 1 },
  radio: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 2,
    borderColor: '#9aa9a5',
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioDot: { width: 11, height: 11, borderRadius: 6, backgroundColor: ACCENT },
  error: { color: '#b3261e', fontSize: 14 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderBottomWidth: 1,
    borderColor: '#0000001a',
  },
  back: { flexDirection: 'row', alignItems: 'center', minHeight: 44, paddingRight: 8 },
  tabs: { flexDirection: 'row', gap: 8 },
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
  banner: { backgroundColor: '#fff4d6', padding: 10, borderRadius: 10 },
  bannerText: { color: '#5c4300', fontSize: 13 },
  count: { fontVariant: ['tabular-nums'], fontWeight: '600', color: p.ink },
  track: { height: 12, borderRadius: 6, backgroundColor: '#eef1ef', overflow: 'hidden' },
  fill: { height: '100%', borderRadius: 6, backgroundColor: ACCENT },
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
  quiet: { padding: 8, minHeight: 40, minWidth: 40, alignItems: 'center', justifyContent: 'center' },
  quietText: { color: ACCENT, fontWeight: '600', fontSize: 15 },
});
