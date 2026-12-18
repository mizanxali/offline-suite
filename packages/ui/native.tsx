// Phone helpers shared by the React Native screens on iPhone and Android.
// Import from '@suite/ui/native' in apps/<slug>/ios only; the browser and Mac
// screens never load this file.
//
// iOS has a native text prompt (Alert.prompt) and action sheet
// (ActionSheetIOS); Android has neither, so there they are drawn by
// <DialogHost />, which the mobile client mounts once above every app.

import { useRef, useSyncExternalStore } from 'react';
import {
  ActionSheetIOS,
  Alert,
  Modal,
  NativeModules,
  Platform,
  Pressable,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import FS from 'react-native-fs';
import { keepLocalCopy } from '@react-native-documents/picker';
import { PERMISSIONS, RESULTS, request } from 'react-native-permissions';
import { palette as p } from './index';

export const isIOS = Platform.OS === 'ios';

/** What the screens call this device in sentences: "Link this iPhone", "this phone". */
export const deviceNoun = isIOS ? 'iPhone' : 'phone';

/**
 * Private app data the person never browses: Library/Application Support on
 * iPhone, the app's internal files folder on Android (react-native-fs has no
 * LibraryDirectoryPath there).
 */
export const appSupportDir = isIOS
  ? FS.LibraryDirectoryPath + '/Application Support'
  : FS.DocumentDirectoryPath + '/Application Support';

/** Asks for the camera (link codes, Photos, Meet). True when granted. */
export async function requestCamera() {
  const result = await request(isIOS ? PERMISSIONS.IOS.CAMERA : PERMISSIONS.ANDROID.CAMERA);
  return result === RESULTS.GRANTED;
}

const plain = (uri: string) => decodeURIComponent(uri.replace(/^file:\/\//, ''));

/**
 * Filesystem paths for files chosen in the system document picker (import
 * mode), in the order given, or null where a copy failed. iOS already copied
 * them into the app's tmp folder. Android hands out content:// URIs, so they
 * are copied into the caches folder first. Callers delete the copies.
 */
export async function pickedPaths(files: { uri: string; name: string | null }[]) {
  if (!files.length) return [];
  if (isIOS) return files.map((f) => plain(f.uri));
  const [first, ...rest] = files.map((f) => ({ uri: f.uri, fileName: f.name || 'File' }));
  const copies = await keepLocalCopy({ files: [first, ...rest], destination: 'cachesDirectory' });
  return files.map((f) => {
    const c = copies.find((x) => x.sourceUri === f.uri);
    return c?.status === 'success' ? plain(c.localUri) : null;
  });
}

const MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  html: 'text/html',
  json: 'application/json',
  zip: 'application/zip',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const mimeOf = (path: string) => MIME[path.split('.').pop()?.toLowerCase() ?? ''] ?? null;

/**
 * The system share sheet for a local file (a path in the app's files or
 * caches folder). iOS: AirDrop, Save Image, Save to Files. Android: the
 * chooser with every app that accepts the type, through the app's
 * SuiteShare module, because React Native's Share sends only text there.
 */
export async function shareFile(path: string, title: string, mime?: string | null) {
  const plain = path.replace(/^file:\/\//, '');
  if (isIOS) {
    await Share.share({ url: 'file://' + plain, title });
    return;
  }
  const native = NativeModules.SuiteShare as
    | { shareFile(path: string, mime: string | null, title: string): Promise<void> }
    | undefined;
  if (!native) throw Error('This build cannot share files.');
  await native.shareFile(plain, mime || mimeOf(plain), title);
}

type Option = { text: string; destructive?: boolean };
type Dialog =
  | {
      kind: 'prompt';
      title: string;
      message?: string;
      initial: string;
      ok: string;
      done: (value: string | null) => void;
    }
  | { kind: 'sheet'; title?: string; options: Option[]; done: (index: number | null) => void };

let current: Dialog | null = null;
// Keys each dialog so a new prompt starts from its own text.
let shown = 0;
const listeners = new Set<() => void>();
function show(d: Dialog | null) {
  current = d;
  shown++;
  for (const f of listeners) f();
}

/** A one-line text prompt. Resolves with the text on OK, or null on Cancel. */
export function promptText(
  title: string,
  message?: string,
  initial = '',
  ok = 'OK',
): Promise<string | null> {
  return new Promise((resolve) => {
    if (isIOS) {
      Alert.prompt(
        title,
        message,
        [
          { text: 'Cancel', style: 'cancel', onPress: () => resolve(null) },
          { text: ok, isPreferred: true, onPress: (v?: string) => resolve(v ?? '') },
        ],
        'plain-text',
        initial,
      );
      return;
    }
    show({ kind: 'prompt', title, message, initial, ok, done: resolve });
  });
}

/** An action sheet with a Cancel row. Resolves with the chosen option's index, or null. */
export function actionSheet(title: string | undefined, options: Option[]): Promise<number | null> {
  return new Promise((resolve) => {
    if (isIOS) {
      const destructive = options
        .map((o, i) => (o.destructive ? i : -1))
        .filter((i) => i >= 0);
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title,
          options: [...options.map((o) => o.text), 'Cancel'],
          destructiveButtonIndex: destructive,
          cancelButtonIndex: options.length,
        },
        (i) => resolve(i < options.length ? i : null),
      );
      return;
    }
    show({ kind: 'sheet', title, options, done: resolve });
  });
}

function Prompt({ d }: { d: Extract<Dialog, { kind: 'prompt' }> }) {
  const value = useRef(d.initial);
  const finish = (v: string | null) => {
    show(null);
    d.done(v);
  };
  return (
    <View style={s.card}>
      <Text style={s.title}>{d.title}</Text>
      {!!d.message && <Text style={s.message}>{d.message}</Text>}
      <TextInput
        autoFocus
        defaultValue={d.initial}
        accessibilityLabel={d.title}
        onChangeText={(t) => (value.current = t)}
        onSubmitEditing={() => finish(value.current)}
        selectTextOnFocus
        style={s.input}
      />
      <View style={s.buttons}>
        <Pressable accessibilityRole="button" onPress={() => finish(null)} style={s.button}>
          <Text style={s.buttonText}>Cancel</Text>
        </Pressable>
        <Pressable accessibilityRole="button" onPress={() => finish(value.current)} style={s.button}>
          <Text style={[s.buttonText, s.strong]}>{d.ok}</Text>
        </Pressable>
      </View>
    </View>
  );
}

function Sheet({ d }: { d: Extract<Dialog, { kind: 'sheet' }> }) {
  const finish = (i: number | null) => {
    show(null);
    d.done(i);
  };
  return (
    <View style={s.card}>
      {!!d.title && <Text style={s.title}>{d.title}</Text>}
      {d.options.map((o, i) => (
        <Pressable
          key={i}
          accessibilityRole="button"
          onPress={() => finish(i)}
          style={({ pressed }) => [s.row, pressed && { opacity: 0.6 }]}
        >
          <Text style={[s.rowText, o.destructive && s.danger]}>{o.text}</Text>
        </Pressable>
      ))}
      <Pressable accessibilityRole="button" onPress={() => finish(null)} style={s.row}>
        <Text style={[s.rowText, s.strong]}>Cancel</Text>
      </Pressable>
    </View>
  );
}

const subscribe = (f: () => void) => {
  listeners.add(f);
  return () => {
    listeners.delete(f);
  };
};

/** Draws Android's prompts and action sheets. Mounted once by the mobile client. */
export function DialogHost() {
  const d = useSyncExternalStore(subscribe, () => current);
  if (isIOS || !d) return null;
  const cancel = () => {
    show(null);
    d.done(null);
  };
  return (
    <Modal transparent animationType="fade" visible onRequestClose={cancel}>
      <Pressable style={s.scrim} onPress={cancel}>
        <Pressable onPress={() => {}}>
          {d.kind === 'prompt' ? <Prompt key={shown} d={d} /> : <Sheet d={d} />}
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const s = StyleSheet.create({
  scrim: {
    flex: 1,
    justifyContent: 'center',
    padding: 24,
    backgroundColor: 'rgba(0,0,0,0.35)',
  },
  card: { backgroundColor: p.paper, borderRadius: 14, padding: 18, gap: 10 },
  title: { fontSize: 17, fontWeight: '600', color: p.ink },
  message: { fontSize: 14, color: p.muted },
  input: {
    borderWidth: 1,
    borderColor: p.rule,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 16,
    color: p.ink,
    backgroundColor: '#fff',
  },
  buttons: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8 },
  button: { paddingHorizontal: 12, paddingVertical: 10, minHeight: 44, justifyContent: 'center' },
  buttonText: { fontSize: 16, color: p.accent },
  strong: { fontWeight: '600' },
  row: { minHeight: 48, justifyContent: 'center', borderTopWidth: 1, borderTopColor: p.rule },
  rowText: { fontSize: 16, color: p.accent },
  danger: { color: '#b42318' },
});
