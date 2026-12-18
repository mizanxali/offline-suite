import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  FlatList,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { Camera, type CameraApi } from 'react-native-camera-kit';
import { request, PERMISSIONS, RESULTS } from 'react-native-permissions';
import FS from 'react-native-fs';
import {
  Camera as CameraIcon,
  ChevronLeft,
  CloudOff,
  Download,
  FolderPlus,
  HardDrive,
  Heart,
  ImagePlus,
  LoaderCircle,
  RotateCcw,
  Share2,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react-native';
import type { AppProps, Workspace } from '@suite/workspace';
import { toByteArray, fromByteArray } from '@suite/workspace/files';
import { palette as p, useWorkspace } from '@suite/ui';
import { describe, type Availability } from '../shared/availability';
import type { LibraryState, PhotoLibrary } from '../shared/library';
import {
  addToAlbum,
  createAlbum,
  removeFromAlbum,
  setFavorite,
  setTrashed,
} from '../shared/photos';
import { filterPhotos, formatBytes, type Album, type Photo, type View as PhotoView } from '../shared/schema';
import { deviceName, syncLabel, useImageSource, useLibrary } from '../shared/usePhotos';
import { makeThumbnail, pickFromLibrary, shareImage } from './media';

// iPhone screen. Capture uses react-native-camera-kit (already in the iOS
// client for QR scanning) and bytes are read with react-native-fs. Import
// uses the system photo picker (react-native-image-picker), and thumbnails
// are made on the phone with @bam.tech/react-native-image-resizer, so the
// phone also backfills previews for originals it downloads.

const ACCENT = '#d44f67';
// Thumbnail and original bytes are shown from files in Caches, named by hash.
const cacheDir = FS.CachesDirectoryPath + '/photos-view';
async function fileUri(bytes: Uint8Array, hash: string) {
  const path = `${cacheDir}/${hash}.img`;
  if (!(await FS.exists(path))) {
    await FS.mkdir(cacheDir);
    await FS.writeFile(path, fromByteArray(bytes), 'base64');
  }
  return 'file://' + path;
}

export default function PhotosPhone({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <View style={s.page}>
        <View style={[s.panel, { margin: 18 }]}>
          <Text style={s.head}>Link this iPhone first</Text>
          <Text style={s.muted}>
            Photos are shared through the workspace you link with your Mac. Open Devices and scan
            the Mac’s link code, then come back.
          </Text>
          <Btn text="Back" press={onClose} />
        </View>
      </View>
    );
  return <Board key={state.space} w={workspace} space={state.space} />;
}

function Btn({
  text,
  press,
  disabled,
  quiet,
  icon,
}: {
  text: string;
  press: () => void;
  disabled?: boolean;
  quiet?: boolean;
  icon?: React.ReactNode;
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
      {icon}
      <Text style={quiet ? s.quietText : s.buttonText}>{text}</Text>
    </Pressable>
  );
}

const options = { makeThumbnail };

function Board({ w, space }: { w: Workspace; space: string }) {
  const { library, state } = useLibrary(w, space, options);
  const ws = useWorkspace(w);
  const [view, setView] = useState<PhotoView>({ kind: 'all' });
  const [open, setOpen] = useState<string | null>(null);
  const [camera, setCamera] = useState(false);
  const albums = useMemo(() => state.albums.filter((a) => !a.trashed), [state.albums]);
  const shown = useMemo(() => filterPhotos(state.photos, state.albums, view), [state.photos, state.albums, view]);
  const album = view.kind === 'album' ? albums.find((a) => a.id === view.id) ?? null : null;
  const { width } = useWindowDimensions();
  const tile = Math.floor((width - 4) / 3);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (v) => {
      if (v !== 'active') void w.data.flushAll().catch(() => {});
    });
    return () => sub.remove();
  }, [w]);
  useEffect(() => {
    if (view.kind === 'album' && state.ready && !album) setView({ kind: 'all' });
  }, [view, album, state.ready]);
  const openPhoto = open ? state.photos.find((x) => x.id === open) ?? null : null;
  useEffect(() => {
    if (open && state.ready && !openPhoto) setOpen(null);
  }, [open, openPhoto, state.ready]);

  const newAlbum = (photoIds: string[] = []) =>
    new Promise<string | null>((resolve) =>
      Alert.prompt('New album', 'Name the album', [
        { text: 'Cancel', style: 'cancel', onPress: () => resolve(null) },
        {
          text: 'Create',
          onPress: (name?: string) =>
            createAlbum(w.data, space, name || 'New album', photoIds)
              .then((doc) => resolve(doc.slice('photos.album.'.length)))
              .catch(() => {
                w.report('Could not create the album.');
                resolve(null);
              }),
        },
      ]),
    );

  const [importing, setImporting] = useState(false);
  const importPhotos = async () => {
    if (importing) return;
    setImporting(true);
    try {
      const picked = await pickFromLibrary();
      if (!picked) return;
      let added = 0;
      for (const image of picked.images) {
        try {
          const doc = await library.add(image);
          if (album) await addToAlbum(w.data, space, album.doc, [doc.slice('photos.photo.'.length)]);
          added++;
        } catch {
          w.report(`Could not import ${image.name}.`);
        }
      }
      if (picked.skipped.length)
        Alert.alert(
          added ? `Imported ${added} photo${added === 1 ? '' : 's'}` : 'Nothing imported',
          `Photos can be up to 8 MB. Skipped: ${picked.skipped.join(', ')}.`,
        );
    } catch {
      w.report('Could not open your photo library.');
    } finally {
      setImporting(false);
    }
  };

  const startCamera = async () => {
    const result = await request(PERMISSIONS.IOS.CAMERA);
    if (result === RESULTS.GRANTED) setCamera(true);
    else w.report('Allow camera access in Settings to take photos.');
  };

  if (camera)
    return (
      <Capture
        onCancel={() => setCamera(false)}
        onPhoto={async (shot) => {
          setCamera(false);
          try {
            const doc = await library.add({ ...shot, source: 'camera', taken: Date.now() });
            if (album) await addToAlbum(w.data, space, album.doc, [doc.slice('photos.photo.'.length)]);
          } catch {
            w.report('Could not save the photo.');
          }
        }}
        onError={() => {
          setCamera(false);
          w.report('Camera unavailable.');
        }}
      />
    );
  if (openPhoto)
    return (
      <Viewer
        w={w}
        space={space}
        library={library}
        state={state}
        photo={openPhoto}
        albums={albums}
        onClose={() => setOpen(null)}
        newAlbum={newAlbum}
      />
    );

  const chip = (v: PhotoView, label: string, key = label) => {
    const active = view.kind === v.kind && (v.kind !== 'album' || (view.kind === 'album' && view.id === v.id));
    return (
      <Pressable
        key={key}
        accessibilityRole="button"
        accessibilityState={{ selected: active }}
        onPress={() => setView(v)}
        style={[s.chip, active && s.chipActive]}
      >
        <Text style={[s.chipText, active && { color: 'white' }]}>{label}</Text>
      </Pressable>
    );
  };

  return (
    <View style={s.page}>
      <View style={s.header}>
        <View style={{ flex: 1 }}>
          <Text style={s.title}>Photos</Text>
          <Text style={s.muted}>{syncLabel(ws)}</Text>
        </View>
        <Btn
          text={importing ? 'Importing…' : 'Import'}
          quiet
          disabled={importing}
          press={() => void importPhotos()}
          icon={<ImagePlus size={16} color={p.accent} />}
        />
        <Btn text="Take photo" press={() => void startCamera()} icon={<CameraIcon size={16} color="white" />} />
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={s.chips} contentContainerStyle={{ gap: 8, paddingHorizontal: 12 }}>
        {chip({ kind: 'all' }, 'Photos')}
        {chip({ kind: 'favorites' }, 'Favorites')}
        {albums.map((a) => chip({ kind: 'album', id: a.id }, a.name, a.id))}
        <Pressable accessibilityRole="button" onPress={() => void newAlbum().then((id) => id && setView({ kind: 'album', id }))} style={s.chip}>
          <Text style={s.chipText}>+ Album</Text>
        </Pressable>
        {chip({ kind: 'trash' }, 'Trash')}
      </ScrollView>
      {!state.ready ? (
        <ActivityIndicator style={{ marginTop: 40 }} />
      ) : (
        <FlatList
          data={shown}
          keyExtractor={(x) => x.doc}
          numColumns={3}
          columnWrapperStyle={{ gap: 2 }}
          contentContainerStyle={{ gap: 2 }}
          ListEmptyComponent={
            <Text style={[s.muted, { padding: 24 }]}>
              {view.kind === 'trash'
                ? 'Trash is empty.'
                : view.kind === 'album'
                  ? 'This album is empty. Open a photo to add it.'
                  : 'Take a photo of your Mac, or import one from your library. It appears in the Mac gallery when your devices connect.'}
            </Text>
          }
          renderItem={({ item }) => (
            <Tile library={library} state={state} photo={item} size={tile} onOpen={() => setOpen(item.id)} />
          )}
        />
      )}
    </View>
  );
}

type Shot = { bytes: Uint8Array; name: string; mime: string; width: number; height: number };
function Capture({
  onPhoto,
  onCancel,
  onError,
}: {
  onPhoto: (shot: Shot) => void;
  onCancel: () => void;
  onError: () => void;
}) {
  const ref = useRef<CameraApi>(null);
  const [busy, setBusy] = useState(false);
  const shoot = useCallback(async () => {
    if (!ref.current || busy) return;
    setBusy(true);
    try {
      const shot = await ref.current.capture();
      const path = shot.path ?? shot.uri.replace(/^file:\/\//, '');
      const bytes = toByteArray(await FS.readFile(path, 'base64'));
      // The camera writes a temporary file; the shared file cache now owns the bytes.
      void FS.unlink(path).catch(() => {});
      onPhoto({ bytes, name: shot.name || `IMG_${Date.now()}.jpg`, mime: 'image/jpeg', width: shot.width, height: shot.height });
    } catch {
      onError();
    } finally {
      setBusy(false);
    }
  }, [busy, onPhoto, onError]);
  return (
    <View style={{ flex: 1, backgroundColor: 'black' }}>
      <Suspense fallback={<ActivityIndicator style={{ flex: 1 }} />}>
        <Camera ref={ref} style={{ flex: 1 }} onError={onError} />
      </Suspense>
      <View style={s.shutterRow}>
        <Pressable accessibilityRole="button" accessibilityLabel="Cancel" onPress={onCancel} hitSlop={10}>
          <X size={28} color="white" />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Take photo"
          onPress={() => void shoot()}
          disabled={busy}
          style={({ pressed }) => [s.shutter, { opacity: busy || pressed ? 0.6 : 1 }]}
        />
        <View style={{ width: 28 }} />
      </View>
    </View>
  );
}

function StatusIcon({ a, size = 14, color = p.muted }: { a: Availability; size?: number; color?: string }) {
  if (a.status === 'local') return <HardDrive size={size} color={color} />;
  if (a.status === 'peer') return <Smartphone size={size} color={color} />;
  if (a.status === 'transferring') return <LoaderCircle size={size} color={color} />;
  return <CloudOff size={size} color={color} />;
}

function Tile({
  library,
  state,
  photo,
  size,
  onOpen,
}: {
  library: PhotoLibrary;
  state: LibraryState;
  photo: Photo;
  size: number;
  onOpen: () => void;
}) {
  const thumb = library.availability(photo, 'thumb');
  const original = library.availability(photo, 'original');
  // Without a preview, a tiny local original is still worth showing.
  const hash = photo.thumb?.hash ?? (original.status === 'local' && photo.original ? photo.original.hash : null);
  const local = photo.thumb ? thumb.status === 'local' : original.status === 'local';
  const src = useImageSource(library, hash, local, fileUri);
  const name = (a: string) => deviceName(a, state.peers.self);
  return (
    <Pressable accessibilityRole="imagebutton" accessibilityLabel={photo.name} onPress={onOpen} style={{ width: size, height: size, backgroundColor: '#e9eeeb' }}>
      {src ? (
        <Image source={{ uri: src }} style={{ width: size, height: size }} resizeMode="cover" />
      ) : (
        <View style={s.placeholder}>
          <StatusIcon a={thumb.status === 'none' ? original : thumb} size={20} />
          <Text style={s.tiny} numberOfLines={3}>
            {thumb.status === 'none' ? 'No preview yet' : describe(thumb, name)}
          </Text>
        </View>
      )}
      {photo.favorite && (
        <View style={s.fav}>
          <Heart size={14} color="white" fill="white" />
        </View>
      )}
      {(original.status === 'transferring' || thumb.status === 'transferring') && (
        <View style={s.badge}>
          <ActivityIndicator size="small" />
        </View>
      )}
    </Pressable>
  );
}

function Viewer({
  w,
  space,
  library,
  state,
  photo,
  albums,
  onClose,
  newAlbum,
}: {
  w: Workspace;
  space: string;
  library: PhotoLibrary;
  state: LibraryState;
  photo: Photo;
  albums: Album[];
  onClose: () => void;
  newAlbum: (photoIds: string[]) => Promise<string | null>;
}) {
  const original = library.availability(photo, 'original');
  const thumb = library.availability(photo, 'thumb');
  const big = useImageSource(library, photo.original?.hash ?? null, original.status === 'local', fileUri);
  const small = useImageSource(library, photo.thumb?.hash ?? null, thumb.status === 'local', fileUri);
  const self = state.peers.self;
  const name = (a: string) => deviceName(a, self);
  const kept = photo.kept.includes(self);
  const { width } = useWindowDimensions();
  const ratio = photo.width && photo.height ? photo.height / photo.width : 0.75;
  const run = (fn: () => Promise<unknown>, failure: string) => void fn().catch(() => w.report(failure));
  const holders = photo.original ? (photo.holders[photo.original.hash] ?? []) : [];

  return (
    <View style={s.page}>
      <View style={s.header}>
        <Pressable accessibilityRole="button" accessibilityLabel="Back to gallery" onPress={onClose} hitSlop={10}>
          <ChevronLeft size={26} color={p.ink} />
        </Pressable>
        <Text style={[s.head, { flex: 1 }]} numberOfLines={1}>
          {photo.name || 'Photo'}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={photo.favorite ? 'Unfavorite' : 'Favorite'}
          onPress={() => run(() => setFavorite(w.data, space, photo.doc, !photo.favorite), 'Could not update the photo.')}
          hitSlop={10}
        >
          <Heart size={22} color={ACCENT} fill={photo.favorite ? ACCENT : 'none'} />
        </Pressable>
      </View>
      <ScrollView contentContainerStyle={{ paddingBottom: 40 }}>
        <View style={{ width, height: Math.min(width * ratio, width * 1.4), backgroundColor: '#0d1413', justifyContent: 'center', alignItems: 'center' }}>
          {big || small ? (
            <Image source={{ uri: big ?? small! }} style={{ width: '100%', height: '100%' }} resizeMode="contain" />
          ) : (
            <StatusIcon a={original} size={40} color="#c9d3cf" />
          )}
          {!big && small && (
            <Text style={s.previewNote}>Preview · {describe(original, name)}</Text>
          )}
        </View>
        <View style={[s.panel, { margin: 12 }]}>
          <Text style={s.muted}>
            {new Date(photo.taken).toLocaleString()} · {photo.source === 'camera' ? 'Camera' : 'Imported'}
            {photo.width ? ` · ${photo.width} × ${photo.height}` : ''}
            {photo.original ? ` · ${formatBytes(photo.original.size)}` : ''}
          </Text>
          <View style={s.row}>
            <StatusIcon a={original} />
            <Text style={[s.body, original.status === 'unavailable' && { color: '#8a2b2b' }]}>
              Original: {describe(original, name)}
            </Text>
          </View>
          {(original.status === 'peer' || original.status === 'unavailable') && (
            <Btn
              text={original.status === 'unavailable' ? 'Retry' : 'Download original'}
              disabled={original.status === 'unavailable' && original.reason === 'no_holder'}
              icon={original.status === 'unavailable' ? <RotateCcw size={16} color="white" /> : <Download size={16} color="white" />}
              press={() =>
                run(
                  () => (original.status === 'unavailable' ? library.retry(photo.id, 'original') : library.requestOriginal(photo.id)),
                  'Could not request the original.',
                )
              }
            />
          )}
          <View style={s.row}>
            <Text style={[s.body, { flex: 1 }]}>Keep on this device</Text>
            <Switch
              value={kept}
              onValueChange={(v) => run(() => library.keep(photo.id, v), 'Could not update Keep on this device.')}
            />
          </View>
          {!kept && library.keepNote(photo.id) && <Text style={s.tiny}>{library.keepNote(photo.id)}</Text>}
          <Text style={s.tiny}>
            {holders.length ? 'Held by ' + holders.map((h) => (h === self ? 'this iPhone' : name(h))).join(', ') : 'No device has recorded the original yet.'}
          </Text>
        </View>
        <View style={[s.panel, { marginHorizontal: 12 }]}>
          <Text style={s.head}>Albums</Text>
          {albums.map((a) => {
            const member = a.members.includes(photo.id);
            return (
              <View key={a.id} style={s.row}>
                <Text style={[s.body, { flex: 1 }]}>{a.name}</Text>
                <Switch
                  value={member}
                  onValueChange={() =>
                    run(() => (member ? removeFromAlbum : addToAlbum)(w.data, space, a.doc, [photo.id]), 'Could not update the album.')
                  }
                />
              </View>
            );
          })}
          <Btn text="New album with this photo" quiet icon={<FolderPlus size={16} color={p.accent} />} press={() => void newAlbum([photo.id])} />
        </View>
        <View style={[s.panel, { margin: 12 }]}>
          <Btn
            text="Save to Photos or share"
            quiet
            disabled={!photo.original || original.status !== 'local'}
            icon={<Download size={16} color={p.accent} />}
            press={() =>
              run(async () => {
                const ref = photo.original!;
                const bytes = await library.read(ref.hash);
                if (!bytes) throw Error('missing');
                await shareImage(bytes, ref.hash, ref.mime, photo.name || 'Photo');
              }, 'Download the original first, then save it.')
            }
          />
          <Btn
            text="Use in another app"
            quiet
            disabled={!photo.original}
            icon={<Share2 size={16} color={p.accent} />}
            press={() => {
              const asset = library.select(photo.id);
              if (asset) Alert.alert('Selected', `"${asset.name}" is ready for other apps.`);
            }}
          />
          {photo.trashed ? (
            <>
              <Btn text="Restore" quiet icon={<RotateCcw size={16} color={p.accent} />} press={() => run(() => setTrashed(w.data, space, photo.doc, false), 'Could not restore the photo.')} />
              <Btn
                text="Delete forever"
                quiet
                icon={<Trash2 size={16} color="#a12a2a" />}
                press={() =>
                  Alert.alert('Delete forever?', 'This removes the photo from every device.', [
                    { text: 'Cancel', style: 'cancel' },
                    { text: 'Delete', style: 'destructive', onPress: () => run(() => library.deleteForever(photo.id), 'Could not delete the photo.') },
                  ])
                }
              />
            </>
          ) : (
            <Btn
              text="Move to Trash"
              quiet
              icon={<Trash2 size={16} color="#a12a2a" />}
              press={() => run(() => setTrashed(w.data, space, photo.doc, true).then(onClose), 'Could not move to Trash.')}
            />
          )}
        </View>
      </ScrollView>
    </View>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: p.paper },
  header: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 10 },
  title: { fontSize: 26, fontWeight: '700', color: p.ink },
  head: { fontSize: 17, fontWeight: '600', color: p.ink },
  body: { fontSize: 15, color: p.ink },
  muted: { fontSize: 13, color: p.muted },
  tiny: { fontSize: 11, color: p.muted, textAlign: 'center' },
  panel: {
    gap: 10,
    padding: 14,
    borderRadius: 14,
    backgroundColor: 'white',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: p.rule,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: ACCENT,
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 14,
  },
  buttonText: { color: 'white', fontWeight: '600', fontSize: 15 },
  quiet: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 8 },
  quietText: { color: p.accent, fontWeight: '600', fontSize: 15 },
  chips: { flexGrow: 0, marginBottom: 8 },
  chip: { paddingVertical: 6, paddingHorizontal: 14, borderRadius: 99, borderWidth: 1, borderColor: p.rule, backgroundColor: 'white' },
  chipActive: { backgroundColor: p.ink, borderColor: p.ink },
  chipText: { fontSize: 14, color: p.ink, fontWeight: '500' },
  placeholder: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 4, padding: 6 },
  fav: { position: 'absolute', top: 6, right: 6 },
  badge: { position: 'absolute', bottom: 6, left: 6 },
  previewNote: {
    position: 'absolute',
    bottom: 10,
    color: 'white',
    backgroundColor: '#000a',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 99,
    fontSize: 12,
    overflow: 'hidden',
  },
  shutterRow: {
    position: 'absolute',
    bottom: 40,
    left: 0,
    right: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
  },
  shutter: { width: 72, height: 72, borderRadius: 36, backgroundColor: 'white', borderWidth: 5, borderColor: '#ffffff88' },
});
