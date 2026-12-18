import { EmptyState } from '@suite/ui/mobile';
import { memo, useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import {
  Alert,
  AppState,
  Image,
  KeyboardAvoidingView,
  Modal,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import FS from 'react-native-fs';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Download,
  ImagePlus,
  Play,
  Plus,
  RotateCcw,
  Smartphone,
  Trash2,
  Type,
  X,
} from 'lucide-react-native';
import type { AppProps, Workspace } from '@suite/workspace';
import { pickAsset } from '@suite/workspace/pick';
import { fromByteArray, toByteArray } from '@suite/workspace/files';
import { palette as p, useWorkspace } from '@suite/ui';
import { describe, exampleAsset, importImage, type AssetTracker } from '../shared/assets';
import { formatSize } from '../shared/bytes';
import {
  BACKGROUNDS,
  MAX_BOXES,
  MAX_IMAGE_BYTES,
  IMAGE_RECT,
  MAX_IMAGES,
  SLIDE_H,
  SLIDE_W,
  TITLE_RECT,
  deckTitle,
  fitRect,
  slideTitle,
  type Background,
  type Box,
  type Rect,
  type Slide,
  type SlideImage,
} from '../shared/schema';
import type { DeckSession } from '../shared/session';
import {
  deviceName,
  remoteLabel,
  syncLabel,
  useAssetInbox,
  useAssets,
  useDeck,
  useDecks,
  useImageSource,
  usePresenter,
  useRemote,
  useSharedText,
} from '../shared/useSlides';
import { deviceNoun, isIOS } from '@suite/ui/native';

// iPhone screen: decks, slide editing (titles, text boxes, notes, example
// images, images shared from Drive or Photos), a remote control for a
// presentation on the Mac, and a full-screen presentation of its own.

const ACCENT = '#b56d05';
// Verified image bytes are shown from files in Caches, named by hash.
const cacheDir = FS.CachesDirectoryPath + '/slides-view';
async function fileUri(bytes: Uint8Array, hash: string) {
  const path = `${cacheDir}/${hash}.img`;
  if (!(await FS.exists(path))) {
    await FS.mkdir(cacheDir);
    await FS.writeFile(path, fromByteArray(bytes), 'base64');
  }
  return 'file://' + path;
}

// The iOS client has no document picker. Images put in Files → On My iPhone →
// Offline Suite → Slides Import can be placed on a slide. They are stored in
// the same hash-addressed cache Drive and Photos use; the slide keeps only the
// reference. Needs UIFileSharingEnabled and LSSupportsOpeningDocumentsInPlace.
const IMPORT_DIR = FS.DocumentDirectoryPath + '/Slides Import';
const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/i;

export default function SlidesPhone({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <View style={s.page}>
        <View style={[s.panel, { margin: 18 }]}>
          <Text style={s.head}>Link this {deviceNoun} first</Text>
          <Text style={s.muted}>
            Slides keeps decks in the workspace you share with your Mac. Open Devices and scan the Mac’s link code, then
            come back to edit decks and use this phone as a remote.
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
  children,
  label,
}: {
  text?: string;
  press: () => void;
  disabled?: boolean;
  quiet?: boolean;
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
      hitSlop={4}
      style={({ pressed }) => [
        quiet ? s.quiet : s.button,
        { opacity: disabled ? 0.35 : pressed ? 0.7 : 1 },
      ]}
    >
      {children}
      {text ? <Text style={quiet ? s.quietText : s.buttonText}>{text}</Text> : null}
    </Pressable>
  );
}

type Screen = { kind: 'list' } | { kind: 'deck'; id: string } | { kind: 'remote' };

function Home({ w, space }: { w: Workspace; space: string }) {
  const state = useWorkspace(w);
  const { decks, ready, create, trash } = useDecks(w, space);
  const [screen, setScreen] = useState<Screen>({ kind: 'list' });
  if (screen.kind === 'remote') return <RemoteScreen w={w} space={space} back={() => setScreen({ kind: 'list' })} />;
  if (screen.kind === 'deck')
    return (
      <DeckScreen
        w={w}
        space={space}
        deck={screen.id}
        back={() => setScreen({ kind: 'list' })}
        remote={() => setScreen({ kind: 'remote' })}
      />
    );
  const add = async () => {
    const id = await create();
    if (id) setScreen({ kind: 'deck', id });
  };
  return (
    <ScrollView style={s.page} contentContainerStyle={{ padding: 14, gap: 12 }}>
      <View style={s.row}>
        <Text accessibilityRole="header" style={s.title}>Slides</Text>
        <Text style={s.muted}>{syncLabel(state)}</Text>
      </View>
      <Pressable style={[s.panel, s.remoteCard]} onPress={() => setScreen({ kind: 'remote' })} accessibilityRole="button">
        <Smartphone color="white" size={26} />
        <View style={{ flex: 1 }}>
          <Text style={[s.head, { color: 'white' }]}>Use as remote</Text>
          <Text style={{ color: '#ffe7c2' }}>Control a presentation running on your Mac</Text>
        </View>
        <ChevronRight color="white" size={22} />
      </Pressable>
      <View style={s.row}>
        <Text style={s.head}>Decks</Text>
        <Btn text="New deck" press={() => void add()}>
          <Plus color="white" size={16} />
        </Btn>
      </View>
      {!ready && <Text style={s.muted}>Loading…</Text>}
      {ready && !decks.length && <EmptyState id="slides">Create a deck here or open one from your linked Mac.</EmptyState>}
      {decks.map((d) => (
        <Pressable
          key={d.id}
          style={s.panel}
          onPress={() => setScreen({ kind: 'deck', id: d.id })}
          onLongPress={() =>
            Alert.alert(deckTitle(d), 'Delete this deck on all your devices?', [
              { text: 'Cancel', style: 'cancel' },
              { text: 'Delete', style: 'destructive', onPress: () => void trash(d.id) },
            ])
          }
        >
          <Text style={s.head}>{deckTitle(d)}</Text>
          <Text style={s.muted}>Edited {new Date(d.edited).toLocaleString()}</Text>
        </Pressable>
      ))}
    </ScrollView>
  );
}

// ---- Deck ------------------------------------------------------------------------

function DeckScreen({
  w,
  space,
  deck,
  back,
  remote,
}: {
  w: Workspace;
  space: string;
  deck: string;
  back: () => void;
  remote: () => void;
}) {
  const { session } = useDeck(w, space, deck);
  const { tracker } = useAssets(w, space, session);
  const inbox = useAssetInbox(w);
  const [editing, setEditing] = useState<string | null>(null);
  const [presenting, setPresenting] = useState(false);

  useEffect(() => {
    if (!session) return;
    const sub = AppState.addEventListener('change', (st) => {
      if (st !== 'active') void session.flush();
    });
    return () => sub.remove();
  }, [session]);

  if (!session)
    return (
      <View style={s.page}>
        <Text style={[s.muted, { padding: 18 }]}>Opening…</Text>
      </View>
    );
  const slide = session.slide(editing);
  if (slide)
    return (
      <SlideScreen
        w={w}
        session={session}
        slide={slide}
        tracker={tracker}
        inbox={inbox}
        back={() => {
          void session.flush();
          setEditing(null);
        }}
      />
    );
  return (
    <View style={s.page}>
      <View style={s.top}>
        <View style={s.row}>
          <Btn quiet text="Decks" press={back}>
            <ChevronLeft color={ACCENT} size={18} />
          </Btn>
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Btn quiet text="Remote" press={remote}>
              <Smartphone color={ACCENT} size={16} />
            </Btn>
            <Btn text="Present" disabled={!session.slides.length} press={() => setPresenting(true)}>
              <Play color="white" size={16} />
            </Btn>
          </View>
        </View>
        <DeckTitle session={session} />
        {session.waiting > 0 && (
          <Text style={s.muted}>
            Waiting for {session.waiting} {session.waiting === 1 ? 'slide' : 'slides'} from another device.
          </Text>
        )}
      </View>
      <ScrollView contentContainerStyle={{ padding: 14, gap: 10 }}>
        {session.slides.map((sl, i) => (
          <Pressable key={sl.id} style={[s.panel, s.slideRow]} onPress={() => setEditing(sl.id)}>
            <Text style={s.num}>{i + 1}</Text>
            <View style={{ width: 128 }}>
              <SlideView slide={sl} tracker={tracker} />
            </View>
            <Text style={[s.body, { flex: 1 }]} numberOfLines={2}>
              {slideTitle(sl)}
            </Text>
            <View>
              <Btn quiet label="Move up" disabled={i === 0} press={() => void session.moveSlide(sl.id, i - 1)}>
                <ChevronUp color={ACCENT} size={20} />
              </Btn>
              <Btn
                quiet
                label="Move down"
                disabled={i === session.slides.length - 1}
                press={() => void session.moveSlide(sl.id, i + 1)}
              >
                <ChevronDown color={ACCENT} size={20} />
              </Btn>
            </View>
          </Pressable>
        ))}
        <Btn
          text="Add slide"
          press={() =>
            void session.addSlide(session.slides[session.slides.length - 1]?.id ?? null).then((id) => id && setEditing(id))
          }
        >
          <Plus color="white" size={16} />
        </Btn>
        {session.deleted().length > 0 && (
          <View style={[s.panel, { gap: 6 }]}>
            <Text style={s.muted}>Deleted slides</Text>
            {session
              .deleted()
              .slice(0, 6)
              .map((d) => (
                <View key={d.id} style={s.row}>
                  <Text style={[s.body, { flex: 1 }]} numberOfLines={1}>
                    {slideTitle(d)}
                  </Text>
                  <Btn quiet text="Restore" press={() => void session.restoreSlide(d.id)}>
                    <RotateCcw color={ACCENT} size={14} />
                  </Btn>
                </View>
              ))}
          </View>
        )}
      </ScrollView>
      {presenting && <PresentModal w={w} session={session} tracker={tracker} close={() => setPresenting(false)} />}
    </View>
  );
}

function DeckTitle({ session }: { session: DeckSession }) {
  const write = useCallback((b: string, a: string) => session.renameDeck(b, a), [session]);
  const [value, change] = useSharedText(session.meta?.title ?? '', write);
  return (
    <TextInput
      style={s.deckTitle}
      accessibilityLabel="Deck title"
      placeholder="Untitled deck"
      value={value}
      maxLength={120}
      onChangeText={change}
      onBlur={() => void session.flush()}
    />
  );
}

function SlideScreen({
  w,
  session,
  slide,
  tracker,
  inbox,
  back,
}: {
  w: Workspace;
  session: DeckSession;
  slide: Slide;
  tracker: AssetTracker;
  inbox: ReturnType<typeof useAssetInbox>;
  back: () => void;
}) {
  const state = useWorkspace(w);
  const name = (a: string) => deviceName(a, state.address);
  const writeTitle = useCallback((b: string, a: string) => session.editText(slide.id, 'title', b, a), [session, slide.id]);
  const writeNotes = useCallback((b: string, a: string) => session.editText(slide.id, 'notes', b, a), [session, slide.id]);
  const [title, setTitle] = useSharedText(slide.title, writeTitle);
  const [notes, setNotes] = useSharedText(slide.notes, writeNotes);
  const full = slide.images.length >= MAX_IMAGES;
  const [importing, setImporting] = useState(false);
  // The shell's picker opens as a sheet over Slides; this slide stays open underneath.
  const choose = async () => {
    const target = slide.id;
    try {
      const asset = await pickAsset(w, { accept: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'], title: 'Insert an image' });
      if (asset) await session.insertImage(target, asset);
    } catch (e) {
      w.report((e as Error).message);
    }
  };
  const example = async () => {
    try {
      await session.insertImage(slide.id, await exampleAsset(w.files, 'sea'), fitRect(16 / 9, IMAGE_RECT));
    } catch {
      w.report('Could not add the example image.');
    }
  };
  return (
    <KeyboardAvoidingView style={s.page} behavior="padding">
      <View style={[s.top, s.row]}>
        <Btn quiet text="Slides" press={back}>
          <ChevronLeft color={ACCENT} size={18} />
        </Btn>
        <View style={{ flexDirection: 'row', gap: 4 }}>
          <Btn quiet label="Duplicate slide" press={() => void session.duplicate(slide.id)}>
            <Copy color={ACCENT} size={18} />
          </Btn>
          <Btn
            quiet
            label="Delete slide"
            press={() =>
              Alert.alert('Delete this slide?', 'You can restore it from the deck.', [
                { text: 'Cancel', style: 'cancel' },
                {
                  text: 'Delete',
                  style: 'destructive',
                  onPress: () => {
                    void session.deleteSlide(slide.id);
                    back();
                  },
                },
              ])
            }
          >
            <Trash2 color="#c0392b" size={18} />
          </Btn>
        </View>
      </View>
      <ScrollView contentContainerStyle={{ padding: 14, gap: 12 }} keyboardShouldPersistTaps="handled">
        <SlideView slide={slide} tracker={tracker} name={name} actions />
        {session.large.has(slide.id) && (
          <Text style={s.warn}>This slide is close to the sync size limit. Move some text to a new slide.</Text>
        )}
        <Text style={s.label}>Title</Text>
        <TextInput style={s.input} value={title} onChangeText={setTitle} placeholder="Title" maxLength={200} onBlur={() => void session.flush()} />
        {slide.boxes.map((b, i) => (
          <BoxField key={b.id} session={session} slide={slide} box={b} n={i + 1} />
        ))}
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          <Btn quiet text="Text box" disabled={slide.boxes.length >= MAX_BOXES} press={() => void session.addBox(slide.id)}>
            <Type color={ACCENT} size={16} />
          </Btn>
          <Btn quiet text="Choose from Drive/Photos" disabled={full} press={() => void choose()}>
            <ImagePlus color={ACCENT} size={16} />
          </Btn>
          <Btn quiet text="Example image (sample)" disabled={full} press={() => void example()}>
            <ImagePlus color={ACCENT} size={16} />
          </Btn>
          {/* The Slides Import folder is reached through the iPhone Files app; Android has no view of it. */}
          {isIOS && (
            <Btn quiet text={importing ? 'Hide imports' : 'Image from Files'} disabled={full} press={() => setImporting(!importing)}>
              <ImagePlus color={ACCENT} size={16} />
            </Btn>
          )}
        </View>
        {importing && !full && (
          <ImportList
            w={w}
            place={async (asset) => {
              await session.insertImage(slide.id, asset);
              setImporting(false);
            }}
          />
        )}
        {inbox.offers.map(({ asset }) => (
          <View key={asset.hash} style={[s.panel, { backgroundColor: '#fff4de' }]}>
            <Text style={s.body}>
              {asset.name} ({formatSize(asset.size)}) was shared from another app.
            </Text>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <Btn
                text="Insert on this slide"
                disabled={full}
                press={() => {
                  void session.insertImage(slide.id, asset);
                  inbox.dismiss(asset.hash);
                }}
              />
              <Btn quiet text="Dismiss" press={() => inbox.dismiss(asset.hash)} />
            </View>
          </View>
        ))}
        {slide.images.map((img) => (
          <View key={img.id} style={s.row}>
            <Text style={[s.muted, { flex: 1 }]} numberOfLines={2}>
              {img.ref.name} · {describe(tracker.status(img.ref.hash), name)}
            </Text>
            <Btn quiet label="Remove image" press={() => void session.removeImage(slide.id, img.id)}>
              <X color="#c0392b" size={16} />
            </Btn>
          </View>
        ))}
        <Text style={s.label}>Background</Text>
        <View style={{ flexDirection: 'row', gap: 10 }}>
          {(Object.keys(BACKGROUNDS) as Background[]).map((bg) => (
            <Pressable
              key={bg}
              accessibilityRole="button"
              accessibilityLabel={`${BACKGROUNDS[bg].name} background`}
              accessibilityState={{ selected: slide.bg === bg }}
              onPress={() => void session.setBackground(slide.id, bg)}
              style={[s.swatch, { backgroundColor: BACKGROUNDS[bg].fill }, slide.bg === bg && s.swatchOn]}
            />
          ))}
        </View>
        <Text style={s.label}>Presenter notes · never shown to the audience</Text>
        <TextInput
          style={[s.input, { minHeight: 100, textAlignVertical: 'top' }]}
          multiline
          value={notes}
          onChangeText={setNotes}
          placeholder="What to say on this slide"
          maxLength={4000}
          onBlur={() => void session.flush()}
        />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

type Incoming = { name: string; path: string; size: number };

/** Images in the Slides Import folder; tapping one stores it by hash and places it. */
function ImportList({ w, place }: { w: Workspace; place: (asset: Awaited<ReturnType<typeof importImage>>) => Promise<void> }) {
  const [files, setFiles] = useState<Incoming[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const scan = useCallback(async () => {
    try {
      await FS.mkdir(IMPORT_DIR);
      const items = await FS.readDir(IMPORT_DIR);
      setFiles(
        items
          .filter((i) => i.isFile() && IMAGE_FILE.test(i.name))
          .map((i) => ({ name: i.name, path: i.path, size: Number(i.size) }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      );
    } catch {
      setFiles([]);
      setMessage('Could not read the Slides Import folder.');
    }
  }, []);
  useEffect(() => {
    void scan();
  }, [scan]);
  const add = async (f: Incoming) => {
    setMessage(null);
    // Check the size before reading, so a large file is never loaded.
    if (f.size > MAX_IMAGE_BYTES) {
      setMessage(`“${f.name}” is ${formatSize(f.size)}. Slides keeps images up to 8 MB.`);
      return;
    }
    setBusy(f.path);
    try {
      const bytes = toByteArray(await FS.readFile(f.path, 'base64'));
      await place(await importImage(w.files, bytes, f.name));
    } catch (e) {
      setMessage(e instanceof Error && e.message.startsWith('Choose') ? e.message : `Could not add “${f.name}”.`);
    } finally {
      setBusy(null);
    }
  };
  return (
    <View style={[s.panel, { gap: 6 }]}>
      <View style={s.row}>
        <Text style={s.label}>Slides Import folder</Text>
        <Btn quiet text="Refresh" press={() => void scan()}>
          <RotateCcw color={ACCENT} size={14} />
        </Btn>
      </View>
      {files && !files.length && (
        <Text style={s.muted}>
          Put PNG, JPEG, GIF or WebP images in Files → On My iPhone → Offline Suite → Slides Import, then tap one here.
        </Text>
      )}
      {files?.map((f) => (
        <Btn key={f.path} quiet text={`${f.name} · ${formatSize(f.size)}`} disabled={!!busy} press={() => void add(f)} />
      ))}
      {message && <Text style={s.warn}>{message}</Text>}
    </View>
  );
}

function BoxField({ session, slide, box, n }: { session: DeckSession; slide: Slide; box: Box; n: number }) {
  const write = useCallback(
    (b: string, a: string) => session.editText(slide.id, { box: box.id }, b, a),
    [session, slide.id, box.id],
  );
  const [text, setText] = useSharedText(box.text, write);
  return (
    <View style={{ gap: 4 }}>
      <View style={s.row}>
        <Text style={s.label}>Text box {n}</Text>
        <Btn quiet label="Delete text box" press={() => void session.deleteBox(slide.id, box.id)}>
          <X color={p.muted} size={14} />
        </Btn>
      </View>
      <TextInput
        style={[s.input, { minHeight: 70, textAlignVertical: 'top' }]}
        multiline
        value={text}
        onChangeText={setText}
        placeholder="Text"
        maxLength={1000}
        onBlur={() => void session.flush()}
      />
    </View>
  );
}

// ---- Slide rendering --------------------------------------------------------------

/** A read-only slide at any width. It takes no notes, so an audience view can never show them. */
const SlideView = memo(function SlideView({
  slide,
  tracker,
  name,
  actions,
}: {
  slide: Slide;
  tracker: AssetTracker;
  name?: (a: string) => string;
  actions?: boolean;
}) {
  const [width, setWidth] = useState(0);
  const k = width / SLIDE_W;
  const at = (r: Rect) => ({ position: 'absolute' as const, left: r.x * k, top: r.y * k, width: r.w * k, height: r.h * k });
  const bg = BACKGROUNDS[slide.bg];
  return (
    <View
      onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)}
      style={{ width: '100%', aspectRatio: SLIDE_W / SLIDE_H, backgroundColor: bg.fill, overflow: 'hidden', borderRadius: 4 }}
      accessibilityLabel={slideTitle(slide)}
    >
      {width > 0 && (
        <>
          {slide.images.map((img) => (
            <View key={img.id} style={at(img.rect)}>
              <ImageView img={img} tracker={tracker} name={name} actions={actions} ink={bg.ink} k={k} />
            </View>
          ))}
          <View style={[at(TITLE_RECT), { justifyContent: 'flex-end' }]}>
            <Text style={{ color: bg.ink, fontSize: 72 * k, fontWeight: '700', lineHeight: 86 * k }} numberOfLines={2}>
              {slide.title}
            </Text>
          </View>
          {slide.boxes.map((b) => (
            <View key={b.id} style={at(b.rect)}>
              <Text style={{ color: bg.ink, fontSize: 40 * k, lineHeight: 48 * k }}>{b.text}</Text>
            </View>
          ))}
        </>
      )}
    </View>
  );
});

function ImageView({
  img,
  tracker,
  name,
  actions,
  ink,
  k,
}: {
  img: SlideImage;
  tracker: AssetTracker;
  name?: (a: string) => string;
  actions?: boolean;
  ink: string;
  k: number;
}) {
  // Subscribe here: thumbnails are memoised and would not see tracker changes.
  useSyncExternalStore(tracker.subscribe, tracker.getVersion);
  const st = tracker.status(img.ref.hash);
  const src = useImageSource(tracker, img.ref.hash, st.status === 'local', fileUri);
  if (st.status === 'local' && src)
    return <Image source={{ uri: src }} style={{ width: '100%', height: '100%' }} resizeMode="contain" accessibilityLabel={img.ref.name} />;
  return (
    <View style={[s.missing, { borderColor: ink }]}>
      <Text style={{ color: ink, fontSize: Math.max(9, 22 * k), textAlign: 'center' }} numberOfLines={3}>
        {st.status === 'local' ? 'Loading…' : describe(st, name)}
      </Text>
      {actions && (st.status === 'peer' || st.status === 'missing') && (
        <Btn
          quiet
          text={st.status === 'peer' ? 'Download' : 'Retry'}
          press={() => (st.status === 'peer' ? void tracker.request(img.ref.hash) : tracker.retry(img.ref.hash))}
        >
          {st.status === 'peer' ? <Download color={ACCENT} size={14} /> : <RotateCcw color={ACCENT} size={14} />}
        </Btn>
      )}
    </View>
  );
}

// ---- Presenting from the phone ---------------------------------------------------

function PresentModal({
  w,
  session,
  tracker,
  close,
}: {
  w: Workspace;
  session: DeckSession;
  tracker: AssetTracker;
  close: () => void;
}) {
  const link = usePresenter(w, session, null);
  const [width, setWidth] = useState(0);
  const current = link ? session.slide(link.presenter.slide) : null;
  return (
    <Modal visible animationType="fade" supportedOrientations={['portrait', 'landscape']} onRequestClose={close}>
      <StatusBar hidden />
      <View style={s.show}>
        {current && (
          <Pressable
            style={{ width: '100%' }}
            onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
            accessibilityLabel="Tap the right side for the next slide, the left side for the previous one"
            onPress={(e) => {
              if (e.nativeEvent.locationX < width / 3) link?.prev();
              else link?.next();
            }}
          >
            <SlideView slide={current} tracker={tracker} />
          </Pressable>
        )}
        <View style={s.showBar}>
          <Btn quiet label="Previous" press={() => link?.prev()}>
            <ChevronLeft color="white" size={22} />
          </Btn>
          <Text style={{ color: 'white' }}>
            {link ? `${link.presenter.index + 1} / ${link.presenter.order.length}` : ''}
          </Text>
          <Btn quiet label="Next" press={() => link?.next()}>
            <ChevronRight color="white" size={22} />
          </Btn>
          <Btn quiet label="Stop presenting" press={close}>
            <X color="white" size={22} />
          </Btn>
        </View>
      </View>
    </Modal>
  );
}

// ---- Remote --------------------------------------------------------------------------

function RemoteScreen({ w, space, back }: { w: Workspace; space: string; back: () => void }) {
  const link = useRemote(w);
  const state = useWorkspace(w);
  const st = link.remote.state;
  const status = link.status();
  const { session } = useDeck(w, space, st && !st.ended ? st.deck : null);
  const { tracker } = useAssets(w, space, session);
  const slide = session?.slide(link.shown()) ?? null;
  const order = session?.slides.map((x) => x.id) ?? [];
  const live = status === 'live';
  const index = slide ? order.indexOf(slide.id) : (st?.index ?? null);
  return (
    <View style={s.page}>
      <View style={[s.top, s.row]}>
        <Btn quiet text="Slides" press={back}>
          <ChevronLeft color={ACCENT} size={18} />
        </Btn>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <View style={[s.dot, live && s.dotLive]} />
          <Text style={s.muted}>{remoteLabel(status, index, st?.count ?? null)}</Text>
        </View>
      </View>
      <ScrollView contentContainerStyle={{ padding: 14, gap: 12 }}>
        {link.remote.presenter && live && (
          <Text style={s.muted}>Presenting on {deviceName(link.remote.presenter, state.address)}</Text>
        )}
        {status === 'searching' && (
          <View style={s.panel}>
            <Text style={s.head}>No presentation yet</Text>
            <Text style={s.muted}>Start presenting on your Mac. This remote joins it by itself.</Text>
          </View>
        )}
        {slide && tracker && <SlideView slide={slide} tracker={tracker} />}
        <View style={{ flexDirection: 'row', gap: 12 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Previous slide"
            disabled={!live}
            onPress={() => void link.tap('prev', order)}
            style={({ pressed }) => [s.pad, { flex: 1, opacity: !live ? 0.35 : pressed ? 0.7 : 1 }]}
          >
            <ChevronLeft color={ACCENT} size={34} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Next slide"
            disabled={!live}
            onPress={() => void link.tap('next', order)}
            style={({ pressed }) => [s.pad, s.padNext, { flex: 2, opacity: !live ? 0.35 : pressed ? 0.7 : 1 }]}
          >
            <Text style={{ color: 'white', fontSize: 22, fontWeight: '700' }}>Next</Text>
            <ChevronRight color="white" size={34} />
          </Pressable>
        </View>
        {link.problem && <Text style={s.warn}>{link.problem}</Text>}
        {slide && (
          <View style={s.panel}>
            <Text style={s.head}>{slideTitle(slide)}</Text>
            <Text style={[s.body, { fontSize: 18, lineHeight: 26 }]}>{slide.notes || 'No notes for this slide.'}</Text>
          </View>
        )}
      </ScrollView>
    </View>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: p.paper },
  top: { paddingHorizontal: 14, paddingTop: 4, paddingBottom: 8, gap: 8 },
  title: { fontWeight: '700', color: p.ink, fontSize: 28, letterSpacing: -1 },
  head: { fontWeight: '600', fontSize: 19, color: p.ink },
  body: { color: p.ink, fontSize: 15 },
  label: { color: p.muted, fontSize: 13, fontWeight: '600' },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  muted: { color: p.muted, fontSize: 14 },
  warn: { color: '#a5281b', fontSize: 14 },
  panel: { backgroundColor: 'white', padding: 14, borderRadius: 16, gap: 10, borderColor: p.rule, borderWidth: 1 },
  remoteCard: { flexDirection: 'row', alignItems: 'center', gap: 14, backgroundColor: ACCENT, borderColor: ACCENT },
  slideRow: { flexDirection: 'row', alignItems: 'center', padding: 10 },
  num: { color: p.muted, width: 18, textAlign: 'right' },
  button: {
    justifyContent: 'center',
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    alignSelf: 'flex-start',
    paddingVertical: 9,
    paddingHorizontal: 16,
    borderRadius: 12,
    backgroundColor: ACCENT,
  },
  buttonText: { color: 'white', fontWeight: '600' },
  quiet: {
    justifyContent: 'center',
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 6,
    paddingHorizontal: 6,
    borderRadius: 10,
  },
  quietText: { color: ACCENT, fontWeight: '600' },
  deckTitle: { fontSize: 24, fontWeight: '700', color: p.ink, paddingVertical: 4 },
  input: {
    backgroundColor: 'white',
    borderWidth: 1,
    borderColor: p.rule,
    borderRadius: 12,
    padding: 10,
    fontSize: 16,
    color: p.ink,
  },
  swatch: { width: 30, height: 30, borderRadius: 15, borderWidth: 1, borderColor: '#0003' },
  swatchOn: { borderWidth: 3, borderColor: ACCENT },
  missing: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderStyle: 'dashed',
    borderRadius: 6,
    padding: 4,
    opacity: 0.8,
  },
  show: { flex: 1, backgroundColor: 'black', justifyContent: 'center', alignItems: 'center' },
  showBar: {
    position: 'absolute',
    bottom: 30,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingHorizontal: 14,
    paddingVertical: 4,
    borderRadius: 99,
    backgroundColor: '#1d2422cc',
  },
  pad: {
    height: 120,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    backgroundColor: 'white',
    borderWidth: 1,
    borderColor: p.rule,
  },
  padNext: { backgroundColor: ACCENT, borderColor: ACCENT, gap: 6 },
  dot: { width: 9, height: 9, borderRadius: 5, backgroundColor: '#b9c2bf' },
  dotLive: { backgroundColor: '#1f8a4c' },
});
