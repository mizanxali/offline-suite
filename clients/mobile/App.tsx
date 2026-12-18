import { useEffect, useState, useRef } from 'react';
import {
  Alert,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  StyleSheet,
  KeyboardAvoidingView,
  AppState,
  Keyboard,
  Platform,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { Camera, CameraType } from 'react-native-camera-kit';
import QRCode from 'react-native-qrcode-svg';
import {
  StickyNote,
  CircleCheckBig,
  MessagesSquare,
  Contact,
  CalendarDays,
  ClipboardList,
  FileText,
  Folder,
  Images,
  Sheet,
  Presentation,
  PenTool,
  Mail,
  PanelsTopLeft,
  Map,
  Video,
  Sparkles,
  Layers,
  Phone,
} from 'lucide-react-native';
import { apps, type AppId } from '@suite/contracts';
import { palette as p, short, usePad, useWorkspace } from '@suite/ui';
import type { Workspace } from '@suite/workspace';
import { openPhone, type PhoneRuntime } from './runtime';
import { modules } from './registry';
import { AssetPicker } from './AssetPicker';
import { notifications } from '@suite/notifications';
import { DialogHost, deviceNoun, requestCamera } from '@suite/ui/native';
import { routeIntegration } from '../shared/handoffs';
import { useIncomingRing, type IncomingRing } from '../shared/rings';

const icons = {
  keep: StickyNote,
  tasks: CircleCheckBig,
  chat: MessagesSquare,
  contacts: Contact,
  calendar: CalendarDays,
  forms: ClipboardList,
  docs: FileText,
  drive: Folder,
  photos: Images,
  sheets: Sheet,
  slides: Presentation,
  canvas: PenTool,
  mail: Mail,
  sites: PanelsTopLeft,
  maps: Map,
  meet: Video,
  ai: Sparkles,
};
function Button({
  text,
  press,
  disabled = false,
}: {
  text: string;
  press: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={press}
      style={({ pressed }) => [s.button, { opacity: disabled ? 0.45 : pressed ? 0.8 : 1 }]}
    >
      <Text style={s.buttonText}>{text}</Text>
    </Pressable>
  );
}
function Pad({ w, space }: { w: Workspace; space: string }) {
  const pad = usePad(w, space);
  return (
    <View style={s.panel}>
      <Text style={s.head}>Shared pad</Text>
      <TextInput
        multiline
        maxLength={2000}
        accessibilityLabel="Shared pad"
        placeholder="Write a line to your Mac"
        editable={!pad.disabled}
        style={[s.input, { minHeight: 95 }]}
        value={pad.draft}
        onChangeText={pad.edit}
      />
      <Text style={s.body}>{pad.status}</Text>
      {pad.conflict && (
        <>
          <Text>Copy your draft before loading this edit.</Text>
          <Text selectable>{pad.remote}</Text>
          <Button text="Load other edit" press={pad.reload} />
        </>
      )}
      <Button text="Save" disabled={!pad.canSave} press={pad.save} />
    </View>
  );
}
function Devices({ runtime }: { runtime: PhoneRuntime }) {
  const w = runtime.workspace,
    state = useWorkspace(w);
  const [dial, setDial] = useState(''),
    [link, setLink] = useState(''),
    [scan, setScan] = useState(false);
  const reading = useRef(false);
  useEffect(() => {
    const off = w.onEvent((e) => {
      if (e.type === 'webrtc_direct_closed') setDial('');
    });
    const sub = AppState.addEventListener('change', (v) => {
      if (v === 'background') {
        setScan(false);
        setDial('');
        setLink('');
      }
    });
    return () => {
      sub.remove();
      off();
    };
  }, [w]);
  const join = (value: string) => {
    if (reading.current) return;
    reading.current = true;
    setScan(false);
    setLink('');
    w.clearError();
    void w
      .join(value)
      .catch(() => w.report('Check the code and try again.'))
      .finally(() => {
        reading.current = false;
      });
  };
  const camera = async () => {
    if (await requestCamera()) setScan(true);
    else w.report('Allow camera access in Settings or paste the code.');
  };
  return (
    <>
      <View style={s.panel}>
        <Text style={s.head}>Connect over Wi-Fi</Text>
        <Text style={s.body}>
          The Mac app finds this {deviceNoun} automatically. Keep both devices on the same Wi-Fi. For a browser, show a dial code first.
        </Text>
        {dial ? (
          <>
            <View style={s.qr}>
              <QRCode value={dial} size={240} quietZone={8} />
            </View>
            <Button
              text="Close connection"
              press={() =>
                runtime
                  .stopListening()
                  .then(() => setDial(''))
                  .catch(() => w.report('Could not close the listener.'))
              }
            />
          </>
        ) : (
          <Button
            text="Show dial code"
            press={() =>
              runtime
                .listen()
                .then((r) => setDial(r.code))
                .catch(() => w.report('Check local network access and join Wi-Fi.'))
            }
          />
        )}
      </View>
      {!state.space ? (
        <View style={s.panel}>
          <Text style={s.head}>Link this {deviceNoun}</Text>
          <Text style={s.body}>
            On Mac, create a link code. Scan it here to join the same workspace.
          </Text>
          {scan ? (
            <>
              <Camera
                style={{ height: 240 }}
                cameraType={CameraType.Back}
                scanBarcode
                onReadCode={(e) => join(e.nativeEvent.codeStringValue)}
              />
              <Button text="Cancel" press={() => setScan(false)} />
            </>
          ) : (
            <>
              <Button
                text="Scan Mac code"
                disabled={state.joining}
                press={() => camera().catch(() => w.report('Camera unavailable.'))}
              />
              <TextInput
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                style={s.input}
                placeholder="Or paste link code"
                value={link}
                onChangeText={setLink}
              />
              <Button
                text={state.joining ? 'Waiting for Mac…' : 'Join workspace'}
                disabled={!link || state.joining}
                press={() => join(link)}
              />
            </>
          )}
        </View>
      ) : (
        <View style={s.panel}>
          <Text style={s.head}>Linked devices</Text>
          {state.devices.map((id) => (
            <View key={id} style={s.row}>
              <Text style={s.body}>{id === state.address ? `This ${deviceNoun}` : short(id)}</Text>
              {id !== state.address && (
                <Button
                  text="Unlink"
                  press={() =>
                    Alert.alert('Unlink device?', 'It will keep existing copies.', [
                      { text: 'Cancel' },
                      {
                        text: 'Unlink',
                        style: 'destructive',
                        onPress: () => w.unlink(id).catch(() => w.report('Could not unlink.')),
                      },
                    ])
                  }
                />
              )}
            </View>
          ))}
        </View>
      )}
      <Text style={s.body}>This {deviceNoun} · {short(state.address)}</Text>
    </>
  );
}
/** An incoming call while Meet is closed. Meet takes the held ring from the inbox when it opens. */
function IncomingCall({ ring, answer, ignore }: { ring: IncomingRing; answer: () => void; ignore: () => void }) {
  const Icon = ring.video ? Video : Phone;
  return (
    <View style={s.incoming} accessibilityLiveRegion="assertive" accessibilityLabel="Incoming call">
      <View style={s.incomingIcon}>
        <Icon color="white" size={20} />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={s.label} numberOfLines={1}>
          {ring.name}
        </Text>
        <Text style={s.body}>{ring.video ? 'Incoming video call' : 'Incoming call'}</Text>
      </View>
      <Pressable accessibilityRole="button" onPress={ignore} style={s.ignore}>
        <Text style={s.label}>Ignore</Text>
      </Pressable>
      <Button text="Open Meet" press={answer} />
    </View>
  );
}
function Home({ runtime }: { runtime: PhoneRuntime }) {
  const w = runtime.workspace,
    state = useWorkspace(w);
  const [screen, go] = useState<AppId | 'devices' | 'home'>('home');
  const back = () => go('home');
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const sub = AppState.addEventListener('change', (v) => setForeground(v === 'active'));
    return () => sub.remove();
  }, []);
  // Hand-offs to an app that is closed, such as Keep's "Send to AI": hold the payload and open it.
  const current = useRef(screen);
  current.current = screen;
  useEffect(
    () =>
      w.onIntegration((e) => {
        const open = current.current;
        const to = routeIntegration(
          e,
          open === 'home' || open === 'devices' ? null : open,
          (id) => !!modules[id],
        );
        if (to) go(to);
      }),
    [w],
  );
  // Rings while Meet is closed, or while the app is in the background, where Meet cannot
  // show its own screen. Also posted as a notification, which iOS shows in the background.
  const incoming = useIncomingRing(
    w,
    (screen === 'meet' && foreground) || !modules.meet,
    notifications,
  );
  const selected = apps.find((a) => a[0] === screen);
  const Module = selected && modules[selected[0]];
  const connected = state.devices.some((d) => state.nearby.includes(d));
  return (
    <SafeAreaView style={s.page}>
      <View style={[s.row, { paddingHorizontal: 18, paddingVertical: 9 }]}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Layers color={p.accent} />
          <Text style={s.head}>Offline Suite</Text>
        </View>
        <Button
          text={screen === 'home' ? 'Devices' : 'Home'}
          press={() => (screen === 'home' ? go('devices') : back())}
        />
      </View>
      {incoming.ring && screen !== 'meet' && (
        <IncomingCall ring={incoming.ring} answer={() => go('meet')} ignore={incoming.dismiss} />
      )}
      {state.problem && (
        <Pressable onPress={w.clearError} style={s.error}>
          <Text>{state.problem} ×</Text>
        </Pressable>
      )}
      {Module && selected ? (
        <Module workspace={w} appId={selected[0]} onClose={back} />
      ) : (
        <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
          <ScrollView
            key={screen}
            contentContainerStyle={s.content}
            keyboardShouldPersistTaps="handled"
          >
            <Text style={s.title}>
              {screen === 'home' ? 'Workspace' : screen === 'devices' ? 'Devices' : selected?.[1]}
            </Text>
            <Text style={s.body}>{connected ? 'Connected to a linked device' : 'Local only'}</Text>
            {screen === 'devices' ? (
              <Devices runtime={runtime} />
            ) : selected ? (
              <Text style={s.body}>{selected[2]}. This app is planned.</Text>
            ) : (
              <>
                {state.space ? (
                  <Pad w={w} key={state.space} space={state.space} />
                ) : (
                  <View style={s.panel}>
                    <Text style={s.head}>Connect your Mac</Text>
                    <Text style={s.body}>
                      Link your devices over Wi-Fi to share a workspace without internet.
                    </Text>
                    <Button text="Link a device" press={() => go('devices')} />
                  </View>
                )}
                <View style={s.row}>
                  <Text style={s.head}>Apps</Text>
                  <Text style={s.body}>
                    {Object.keys(modules).length} of {apps.length} installed
                  </Text>
                </View>
                <View style={s.grid}>
                  {apps.map(([id, name, , color]) => {
                    const Icon = icons[id];
                    return (
                      <Pressable
                        accessibilityRole="button"
                        key={id}
                        onPress={() => go(id)}
                        style={({ pressed }) => [s.tile, { opacity: pressed ? 0.6 : 1 }]}
                      >
                        <View style={[s.icon, { backgroundColor: color + '18' }]}>
                          <Icon color={color} size={25} strokeWidth={1.8} />
                        </View>
                        <Text style={s.label}>{name}</Text>
                      </Pressable>
                    );
                  })}
                </View>
              </>
            )}
          </ScrollView>
        </KeyboardAvoidingView>
      )}
      {/* Answers `asset.pick` from the open app with Drive files and photos, in a sheet over it. */}
      <AssetPicker w={w} />
    </SafeAreaView>
  );
}
let boot: Promise<PhoneRuntime> | undefined;
export default function App() {
  const [runtime, set] = useState<PhoneRuntime>(),
    [failed, fail] = useState('');
  useEffect(() => {
    // Android's Back hides the keyboard but leaves the field focused, so
    // screens that save on blur (titles, notes, Docs, Slides) would keep an
    // edit unsaved. End editing when the keyboard goes away, as iOS does.
    if (Platform.OS !== 'android') return;
    const sub = Keyboard.addListener('keyboardDidHide', () =>
      TextInput.State.currentlyFocusedInput()?.blur(),
    );
    return () => sub.remove();
  }, []);
  useEffect(() => {
    boot ??= openPhone();
    void boot.then(set, () => fail('Close the app and reopen it to retry secure storage.'));
  }, []);
  return (
    <SafeAreaProvider>
      {runtime ? (
        <Home runtime={runtime} />
      ) : (
        <SafeAreaView style={s.content}>
          <Text>{failed ? 'Workspace unavailable. ' + failed : 'Opening local workspace…'}</Text>
        </SafeAreaView>
      )}
      {/* Android's text prompts and action sheets (iOS uses native ones). */}
      <DialogHost />
    </SafeAreaProvider>
  );
}
const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: p.paper },
  content: { padding: 18, gap: 14, paddingBottom: 48 },
  title: { fontWeight: '700', color: p.ink, fontSize: 32, letterSpacing: -1 },
  head: { fontWeight: '600', fontSize: 19, color: p.ink, letterSpacing: -0.5 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  body: { color: p.muted, fontSize: 15, lineHeight: 21 },
  label: { fontWeight: '500', color: p.ink },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  tile: {
    backgroundColor: 'white',
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    width: '31%',
    height: 103,
    gap: 8,
    borderWidth: 1,
    borderColor: p.rule,
  },
  icon: { padding: 10, borderRadius: 14 },
  panel: {
    backgroundColor: 'white',
    padding: 18,
    borderRadius: 21,
    gap: 12,
    borderColor: p.rule,
    borderWidth: 1,
  },
  button: {
    backgroundColor: p.accent,
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: 12,
    alignItems: 'center',
    minHeight: 44,
  },
  buttonText: { fontWeight: '600', color: 'white', fontSize: 15 },
  qr: { alignItems: 'center' },
  input: {
    color: p.ink,
    fontSize: 16,
    padding: 12,
    borderWidth: 1,
    borderRadius: 12,
    borderColor: p.rule,
    backgroundColor: p.paper,
  },
  error: { padding: 16, backgroundColor: '#ffebe6' },
  incoming: {
    marginHorizontal: 12,
    marginBottom: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 12,
    backgroundColor: 'white',
    borderRadius: 20,
    borderWidth: 1,
    borderColor: p.rule,
    shadowColor: '#122d28',
    shadowOpacity: 0.2,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 8 },
  },
  incomingIcon: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#007e73',
  },
  ignore: { paddingHorizontal: 10, minHeight: 44, justifyContent: 'center' },
});
