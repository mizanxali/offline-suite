import { EmptyState } from '@suite/ui/mobile';
import { useEffect, useState, type ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import {
  BookUser,
  Mic,
  MicOff,
  Phone,
  PhoneIncoming,
  PhoneMissed,
  PhoneOff,
  PhoneOutgoing,
  SwitchCamera,
  Video,
  VideoOff,
  X,
} from 'lucide-react-native';
import type { AppProps, Workspace } from '@suite/workspace';
import { palette as p, useWorkspace } from '@suite/ui';
import { notifications } from '@suite/notifications';
import ContactPicker from '../../contacts/ios/ContactPicker';
import type { Call, CallManager } from '../shared/calls';
import { createRtcSession, unavailableSession, type MediaFactory } from '../shared/media';
import { isAddress } from '../shared/protocol';
import { duration, outcomeLabel, type CallRecord } from '../shared/schema';
import { nameOf, shortAddress, statusLine, useClock, useMeet, when } from '../shared/useMeet';
import { allowCallMedia, native } from './rtc';

const ACCENT = '#007e73';
const RED = '#c8382f';
const GREEN = '#1f9d55';

const phoneMedia: MediaFactory = native
  ? () => createRtcSession(native!.api)
  : () =>
      unavailableSession(
        'Calls on iPhone need the WebRTC module, which this build does not include yet.',
      );

export default function MeetPhone({ workspace, onClose }: AppProps) {
  const meet = useMeet(workspace, phoneMedia);
  const { manager, call } = meet;
  useEffect(() => {
    // The shell posts a notification for a call that rings while Meet is closed or the app is
    // in the background. Ask once here, never at a ring.
    void notifications
      .permission()
      .then((now) => (now === 'default' ? notifications.requestPermission() : now))
      .catch(() => {});
  }, []);
  if (!manager || !meet.ready)
    return (
      <View style={s.screen}>
        <Text style={s.muted}>Opening Meet…</Text>
      </View>
    );
  if (call)
    return <CallScreen manager={manager} call={call} names={meet.names} media={meet.media} />;
  return (
    <Home
      workspace={workspace}
      manager={manager}
      names={meet.names}
      log={meet.log}
      onClose={onClose}
    />
  );
}

function Home({
  workspace,
  manager,
  names,
  log,
  onClose,
}: {
  workspace: Workspace;
  manager: CallManager;
  names: Record<string, string>;
  log: CallRecord[];
  onClose: () => void;
}) {
  const ws = useWorkspace(workspace);
  const [picking, setPicking] = useState(false);
  const [address, setAddress] = useState('');
  const [error, setError] = useState<string | null>(null);
  const devices = ws.devices.filter((d) => d !== ws.address);
  const start = async (peer: string, video: boolean) => {
    setError(null);
    try {
      if (!(await allowCallMedia(video))) {
        setError('Allow the microphone for Offline Suite in Settings to make calls.');
        return;
      }
      await manager.call(peer, { video });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start the call.');
    }
  };
  if (picking)
    return (
      <ContactPicker
        workspace={workspace}
        title="Call a contact"
        requireAddress
        publish={false}
        onCancel={() => setPicking(false)}
        onPick={(e) => {
          setPicking(false);
          if (e.address === ws.address) return setError('That is this device.');
          void start(e.address, false);
        }}
      />
    );
  return (
    <ScrollView
      style={s.screen}
      contentContainerStyle={s.content}
      keyboardShouldPersistTaps="handled"
    >
      <View style={s.head}>
        <Text accessibilityRole="header" style={s.title}>Meet</Text>
        <Pressable
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close Meet"
          hitSlop={10}
        >
          <X size={22} color={p.muted} />
        </Pressable>
      </View>
      <Text style={s.muted}>
        {ws.nearby.length
          ? `${ws.nearby.length} ${ws.nearby.length === 1 ? 'device' : 'devices'} in reach`
          : 'No devices in reach'}
      </Text>
      {!native && (
        <Text style={s.note}>
          This build cannot capture the microphone or camera yet. Incoming calls still show here and
          can be declined.
        </Text>
      )}
      <View style={s.card}>
        <Text style={s.h2}>Start a call</Text>
        {devices.length > 0 && <Text style={s.h3}>My devices</Text>}
        {devices.map((d) => (
          <View key={d} style={s.item}>
            <View style={[s.dot, ws.nearby.includes(d) && s.dotOn]} />
            <View style={s.grow}>
              <Text style={s.name}>{nameOf(names, d)}</Text>
              <Text style={s.small}>{shortAddress(d)}</Text>
            </View>
            <CallButtons label={nameOf(names, d)} onCall={(v) => start(d, v)} />
          </View>
        ))}
        <Pressable
          style={[s.button, !ws.space && s.disabled]}
          disabled={!ws.space}
          onPress={() => setPicking(true)}
          accessibilityRole="button"
        >
          <BookUser size={18} color={ACCENT} />
          <Text style={s.buttonText}>Choose from Contacts</Text>
        </Pressable>
        <View style={s.row}>
          <TextInput
            style={s.input}
            placeholder="Call an address (off1…)"
            value={address}
            onChangeText={setAddress}
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel="Device address"
          />
          <CallButtons
            label="this address"
            onCall={(v) => {
              const a = address.trim();
              if (!isAddress(a)) return setError('Enter a device address starting with off1.');
              void start(a, v);
            }}
          />
        </View>
        {error && <Text style={s.error}>{error}</Text>}
        <Text style={s.small} selectable>
          Your call address: {ws.address}
        </Text>
      </View>
      <View style={s.card}>
        <Text style={s.h2}>Recent calls</Text>
        {!log.length && <EmptyState id="meet" compact>No recent calls. Your call history stays on this device.</EmptyState>}
        {log.map((r) => {
          const missed = r.dir === 'in' && r.outcome !== 'completed';
          const Icon = r.dir === 'out' ? PhoneOutgoing : missed ? PhoneMissed : PhoneIncoming;
          return (
            <View key={r.id} style={s.item}>
              <Icon size={16} color={missed ? RED : p.muted} />
              <View style={s.grow}>
                <Text style={[s.name, missed && { color: RED }]}>{nameOf(names, r.peer)}</Text>
                <Text style={s.small}>
                  {outcomeLabel(r)}
                  {r.video ? ' video' : ''}
                  {r.connected ? ' · ' + duration(r.ended - r.connected) : ''} · {when(r.at)}
                </Text>
              </View>
              <CallButtons label={nameOf(names, r.peer)} onCall={(v) => start(r.peer, v)} />
            </View>
          );
        })}
      </View>
    </ScrollView>
  );
}

function CallButtons({ onCall, label }: { onCall: (video: boolean) => void; label: string }) {
  return (
    <View style={s.actions}>
      <Pressable
        onPress={() => onCall(false)}
        accessibilityRole="button"
        accessibilityLabel={`Audio call ${label}`}
        hitSlop={6}
        style={s.iconButton}
      >
        <Phone size={20} color={ACCENT} />
      </Pressable>
      <Pressable
        onPress={() => onCall(true)}
        accessibilityRole="button"
        accessibilityLabel={`Video call ${label}`}
        hitSlop={6}
        style={s.iconButton}
      >
        <Video size={20} color={ACCENT} />
      </Pressable>
    </View>
  );
}

function CallScreen({
  manager,
  call,
  names,
  media,
}: {
  manager: CallManager;
  call: Call;
  names: Record<string, string>;
  media: number;
}) {
  const now = useClock(call.phase === 'connected');
  const [cameras, setCameras] = useState(0);
  useEffect(() => {
    if (call.live) void manager.cameras().then(setCameras);
  }, [manager, call.live, call.cam]);
  const name = nameOf(names, call.peer);
  const ended = call.phase === 'ended';
  const showRemote =
    call.remoteCam && (call.phase === 'connected' || call.phase === 'reconnecting');
  const remoteUrl = streamUrl(manager.remoteStream, media);
  const localUrl = streamUrl(manager.localStream, media);
  const View_ = native?.RTCView;
  return (
    <View style={c.screen}>
      <View style={c.stage}>
        {View_ && showRemote && remoteUrl ? (
          <View_
            key={'remote' + media}
            streamURL={remoteUrl}
            objectFit="cover"
            style={StyleSheet.absoluteFillObject}
            zOrder={0}
          />
        ) : (
          <View style={c.who}>
            <View style={c.avatar}>
              <Text style={c.initial}>{(name.trim()[0] ?? '?').toUpperCase()}</Text>
            </View>
            <Text style={c.name}>{name}</Text>
            <Text style={c.addr}>{shortAddress(call.peer)}</Text>
          </View>
        )}
        {View_ && call.cam && call.live && localUrl && (
          // Keyed by the media version so a new camera track is picked up.
          <View_
            key={'local' + media}
            streamURL={localUrl}
            mirror={manager.mirrored}
            objectFit="cover"
            zOrder={1}
            style={c.self}
          />
        )}
        <View style={c.status} accessibilityLiveRegion="polite">
          <Text style={c.statusText}>
            {showRemote ? name + ' · ' : ''}
            {statusLine(call, now)}
            {!call.remoteMic && call.phase === 'connected' ? ' · muted' : ''}
          </Text>
        </View>
        {call.note && !ended && <Text style={c.notice}>{call.note}</Text>}
      </View>
      <View style={c.controls}>
        {call.phase === 'incoming' ? (
          <>
            <Round label="Decline" color={RED} onPress={() => void manager.decline()}>
              <PhoneOff size={26} color="white" />
            </Round>
            <Round
              label="Accept audio"
              color={GREEN}
              onPress={() => void allowCallMedia(false).then(() => manager.accept({ video: false }))}
            >
              <Phone size={26} color="white" />
            </Round>
            <Round
              label="Accept with video"
              color={GREEN}
              onPress={() => void allowCallMedia(true).then(() => manager.accept({ video: true }))}
            >
              <Video size={26} color="white" />
            </Round>
          </>
        ) : ended ? (
          <Round label="Close" onPress={() => manager.dismiss()}>
            <X size={26} color="white" />
          </Round>
        ) : (
          <>
            <Round
              label={call.mic ? 'Mute' : 'Unmute'}
              off={!call.mic}
              disabled={!call.live}
              onPress={() => manager.setMic(!call.mic)}
            >
              {call.mic ? <Mic size={26} color="white" /> : <MicOff size={26} color="#0f1c1b" />}
            </Round>
            <Round
              label={call.cam ? 'Turn camera off' : 'Turn camera on'}
              off={!call.cam}
              disabled={!call.live}
              onPress={() => void manager.setCamera(!call.cam)}
            >
              {call.cam ? (
                <Video size={26} color="white" />
              ) : (
                <VideoOff size={26} color="#0f1c1b" />
              )}
            </Round>
            {cameras > 1 && (
              <Round
                label="Switch camera"
                disabled={!call.cam}
                onPress={() => void manager.switchCamera()}
              >
                <SwitchCamera size={26} color="white" />
              </Round>
            )}
            <Round label="Hang up" color={RED} onPress={() => void manager.hangup()}>
              <PhoneOff size={26} color="white" />
            </Round>
          </>
        )}
      </View>
    </View>
  );
}

function Round({
  label,
  color,
  off,
  disabled,
  onPress,
  children,
}: {
  label: string;
  color?: string;
  off?: boolean;
  disabled?: boolean;
  onPress: () => void;
  children: ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled, selected: !!off }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        c.round,
        { backgroundColor: off ? 'white' : (color ?? '#ffffff26') },
        (pressed || disabled) && { opacity: disabled ? 0.4 : 0.75 },
      ]}
    >
      {children}
    </Pressable>
  );
}

/** react-native-webrtc streams render through their URL. `version` changes when tracks do. */
function streamUrl(stream: unknown, version: number) {
  void version;
  const s = stream as { toURL?: () => string; getTracks?: () => unknown[] } | null;
  if (!s?.toURL || !s.getTracks?.().length) return null;
  return s.toURL();
}

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: p.paper },
  content: { padding: 16, gap: 12, paddingBottom: 40 },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { fontSize: 28, fontWeight: '700', color: p.ink },
  muted: { color: p.muted, fontSize: 14 },
  note: { backgroundColor: '#e1f2ef', borderRadius: 8, padding: 10, fontSize: 13, color: p.ink },
  card: {
    backgroundColor: 'white',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: p.rule,
    padding: 14,
    gap: 10,
  },
  h2: { fontSize: 17, fontWeight: '600', color: p.ink },
  h3: { fontSize: 13, fontWeight: '600', color: p.muted },
  item: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 6 },
  grow: { flex: 1, minWidth: 0 },
  name: { fontSize: 16, color: p.ink, fontWeight: '500' },
  small: { fontSize: 12, color: p.muted },
  dot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#b9bdc4' },
  dotOn: { backgroundColor: '#2aa36b' },
  actions: { flexDirection: 'row', gap: 4 },
  iconButton: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  button: {
    justifyContent: 'center',
    minHeight: 44,
    flexDirection: 'row',
    gap: 8,
    alignItems: 'center',
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderColor: p.rule,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  buttonText: { color: ACCENT, fontSize: 15, fontWeight: '500' },
  disabled: { opacity: 0.4 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  input: {
    flex: 1,
    borderWidth: 1,
    borderColor: p.rule,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 9,
    fontSize: 15,
  },
  error: { color: RED, fontSize: 13 },
});

const c = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#0f1c1b' },
  stage: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  who: { alignItems: 'center', gap: 8 },
  avatar: {
    width: 112,
    height: 112,
    borderRadius: 56,
    backgroundColor: ACCENT,
    alignItems: 'center',
    justifyContent: 'center',
  },
  initial: { color: 'white', fontSize: 46, fontWeight: '600' },
  name: { color: 'white', fontSize: 26, fontWeight: '600' },
  addr: { color: '#ffffff99', fontSize: 13 },
  self: {
    position: 'absolute',
    right: 16,
    bottom: 16,
    width: 110,
    height: 160,
    borderRadius: 12,
    overflow: 'hidden',
  },
  status: {
    position: 'absolute',
    top: 16,
    backgroundColor: '#0009',
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 6,
  },
  statusText: { color: 'white', fontSize: 15, fontVariant: ['tabular-nums'] },
  notice: {
    position: 'absolute',
    bottom: 16,
    left: 16,
    right: 140,
    color: 'white',
    backgroundColor: '#000a',
    padding: 8,
    borderRadius: 8,
    fontSize: 13,
  },
  controls: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 18,
    paddingVertical: 22,
    paddingBottom: 34,
    backgroundColor: '#0a1413',
  },
  round: {
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
