import { EmptyState } from '@suite/ui/mobile';
import { useEffect, useState } from 'react';
import {
  Alert,
  AppState,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { AppProps, Workspace } from '@suite/workspace';
import { palette as p, useWorkspace } from '@suite/ui';
import { connection, saveLabel, useDocSession, useDocuments } from '../shared/hooks';
import { displayTitle } from '../shared/store';
import { UNTITLED } from '../shared/schema';
import { deviceNoun } from '@suite/ui/native';

function Button({
  text,
  press,
  disabled = false,
  primary = false,
}: {
  text: string;
  press: () => void;
  disabled?: boolean;
  primary?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={press}
      style={({ pressed }) => [
        s.button,
        primary && { backgroundColor: p.accent, borderColor: p.accent },
        { opacity: disabled ? 0.45 : pressed ? 0.75 : 1 },
      ]}
    >
      <Text style={[s.buttonText, primary && { color: 'white' }]}>{text}</Text>
    </Pressable>
  );
}

export default function Docs({ workspace, onClose }: AppProps) {
  const { space } = useWorkspace(workspace);
  if (!space)
    return (
      <View style={s.page}>
        <Text accessibilityRole="header" style={s.title}>Docs</Text>
        <Text style={s.body}>
          Documents live in your workspace. Link this {deviceNoun} to your Mac from Devices first.
        </Text>
        <Button text="Back" press={onClose} />
      </View>
    );
  return <Library w={workspace} space={space} key={space} />;
}

function Library({ w, space }: { w: Workspace; space: string }) {
  const { docs, create } = useDocuments(w, space);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    if (open && docs && !docs.some((d) => d.id === open)) setOpen(null);
  }, [docs, open]);
  if (open) return <Editor w={w} space={space} id={open} key={open} back={() => setOpen(null)} />;
  return (
    <ScrollView contentContainerStyle={s.page}>
      <View style={s.row}>
        <Text accessibilityRole="header" style={s.title}>Docs</Text>
        <Button
          text="New"
          primary
          press={async () => {
            const id = await create();
            if (id) setOpen(id);
          }}
        />
      </View>
      {docs === null && <Text style={s.body}>Loading…</Text>}
      {docs?.length === 0 && <EmptyState id="docs">Create a document to start writing. Changes save as you type.</EmptyState>}
      {docs?.map((d) => (
        <Pressable
          key={d.id}
          accessibilityRole="button"
          onPress={() => setOpen(d.id)}
          style={({ pressed }) => [s.item, { opacity: pressed ? 0.6 : 1 }]}
        >
          <Text style={s.itemText} numberOfLines={1}>
            {displayTitle(d.title)}
          </Text>
        </Pressable>
      ))}
    </ScrollView>
  );
}

type Selection = { start: number; end: number };

function Editor({
  w,
  space,
  id,
  back,
}: {
  w: Workspace;
  space: string;
  id: string;
  back: () => void;
}) {
  const { session, state } = useDocSession(w, space, id);
  const link = connection(useWorkspace(w));
  // Set only right after a remote change, so the field keeps the caret where it belongs.
  const [forced, setForced] = useState<Selection | undefined>();
  useEffect(() => {
    if (session && state.remote) setForced(session.selectionUtf16());
  }, [session, state.version, state.remote]);
  useEffect(() => {
    const sub = AppState.addEventListener('change', (v) => {
      if (v !== 'active') void session?.flush();
    });
    return () => sub.remove();
  }, [session]);
  const ready = state.phase === 'ready' && !!session;
  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
      <View style={s.editor}>
        <View style={s.row}>
          <Button
            text="‹ Docs"
            press={() => {
              void session?.flush();
              back();
            }}
          />
          <Button
            text="Trash"
            disabled={!ready}
            press={() =>
              Alert.alert('Move to trash?', 'This removes it from all your devices.', [
                { text: 'Cancel', style: 'cancel' },
                {
                  text: 'Move to trash',
                  style: 'destructive',
                  onPress: () => void session?.setTrashed(true),
                },
              ])
            }
          />
        </View>
        <TextInput
          accessibilityLabel="Title"
          style={s.titleInput}
          placeholder={UNTITLED}
          value={state.title}
          editable={ready}
          maxLength={200}
          onChangeText={(t) => session?.setTitle(t)}
          onBlur={() => void session?.flush()}
        />
        <View style={[s.row, { justifyContent: 'flex-start', gap: 14 }]} accessibilityRole="text">
          <View style={[s.dot, link.live && { backgroundColor: '#1f9d63' }]} />
          <Text style={s.status}>{link.label}</Text>
          <Text style={s.status}>{saveLabel(state)}</Text>
        </View>
        {state.waiting > 0 && (
          <Text style={s.status}>Waiting for {state.waiting} sections from another device</Text>
        )}
        {state.phase === 'missing' && (
          <Text style={s.note}>This document has not arrived on this device yet.</Text>
        )}
        {state.warning && <Text style={s.note}>{state.warning}</Text>}
        <TextInput
          accessibilityLabel="Document text"
          style={s.textInput}
          multiline
          scrollEnabled
          textAlignVertical="top"
          placeholder={ready ? 'Start writing' : 'Opening…'}
          editable={ready}
          value={state.text}
          selection={forced}
          onChangeText={(t) => session?.input(t)}
          onSelectionChange={(e) => {
            const { start, end } = e.nativeEvent.selection;
            session?.selectUtf16(start, end);
            if (forced) setForced(undefined);
          }}
          onBlur={() => void session?.flush()}
        />
      </View>
    </KeyboardAvoidingView>
  );
}

const s = StyleSheet.create({
  page: { padding: 18, gap: 10 },
  editor: { flex: 1, padding: 16, gap: 8 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { fontSize: 28, fontWeight: '700', color: p.ink },
  body: { color: p.muted, fontSize: 15 },
  item: {
    paddingVertical: 14,
    paddingHorizontal: 12,
    borderRadius: 12,
    backgroundColor: 'white',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: p.rule,
  },
  itemText: { fontSize: 16, color: p.ink, fontWeight: '500' },
  button: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: p.rule,
    backgroundColor: 'white',
  },
  buttonText: { fontWeight: '600', color: p.ink },
  titleInput: { fontSize: 22, fontWeight: '700', color: p.ink, paddingVertical: 4 },
  status: { color: p.muted, fontSize: 13 },
  dot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#b9bdc4' },
  note: { padding: 8, borderRadius: 8, backgroundColor: '#fff6e0', fontSize: 13 },
  textInput: {
    flex: 1,
    fontSize: 17,
    lineHeight: 25,
    color: p.ink,
    padding: 14,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: p.rule,
    backgroundColor: 'white',
  },
});
