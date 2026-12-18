import { EmptyState } from '@suite/ui/mobile';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Alert,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  ArrowLeft,
  ChevronRight,
  CloudDownload,
  CloudOff,
  File as FileIcon,
  FileImage,
  FileText,
  Folder,
  FolderPlus,
  HardDrive,
  Inbox,
  LoaderCircle,
  Pin,
  RefreshCw,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  Upload,
} from 'lucide-react-native';
import FS from 'react-native-fs';
import type { AppProps, Workspace } from '@suite/workspace';
import { fromByteArray, toByteArray } from '@suite/workspace/files';
import { palette as p, useWorkspace } from '@suite/ui';
import { actionSheet, deviceNoun, isIOS, promptText } from '@suite/ui/native';
import { decodeText, encodeText, formatSize, guessMime, sniff } from '../shared/bytes';
import {
  DriveError,
  addRevision,
  assetSelected,
  checkSize,
  createFolder,
  importFile,
  move,
  rename,
  resolveConflict,
  restoreRevision,
  saveAsCopy,
  setTrashed,
} from '../shared/drive';
import { ROOT, cleanName, entryDoc, holdersOf, type Entry, type Revision } from '../shared/schema';
import type { Availability } from '../shared/transfers';
import { moveTargets } from '../shared/tree';
import {
  availabilityLabel,
  deviceLabel,
  syncLabel,
  useDrive,
  when,
  type Drive,
} from '../shared/useDrive';
import { discard, pickFiles, preview, share, sizeOf, type PickedFile } from './native';

// Import and New version use the system Files picker
// (@react-native-documents/picker). Files the person puts in this folder
// (Files app → On My iPhone → Offline Suite → Drive Import) can also be
// imported. It needs UIFileSharingEnabled and LSSupportsOpeningDocumentsInPlace
// in Info.plist to appear in Files. PDFs and other documents open in Quick
// Look (@react-native-documents/viewer).
const IMPORT_DIR = FS.DocumentDirectoryPath + '/Drive Import';
const OPEN_DIR = FS.CachesDirectoryPath + '/DriveOpen';

export default function DrivePhone({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <View style={s.page}>
        <View style={[s.panel, { margin: 18 }]}>
          <Text style={s.head}>Link this {deviceNoun} first</Text>
          <Text style={s.muted}>
            Drive keeps files in the workspace you share with your Mac. Open Devices and scan the
            Mac’s link code, then come back.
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
  primary,
  children,
}: {
  text?: string;
  press: () => void;
  disabled?: boolean;
  quiet?: boolean;
  primary?: boolean;
  children?: ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={text}
      disabled={disabled}
      onPress={press}
      hitSlop={6}
      style={({ pressed }) => [
        quiet ? s.quiet : primary ? s.primary : s.button,
        { opacity: disabled ? 0.45 : pressed ? 0.7 : 1 },
      ]}
    >
      {children}
      {text !== undefined && (
        <Text style={quiet ? s.quietText : primary ? s.primaryText : s.buttonText}>{text}</Text>
      )}
    </Pressable>
  );
}

type Screen =
  | { kind: 'list' }
  | { kind: 'file'; id: string }
  | { kind: 'move'; id: string }
  | { kind: 'import' }
  | { kind: 'trash' };

function Board({ w, space }: { w: Workspace; space: string }) {
  const drive = useDrive(w, space);
  const { tree } = drive;
  const [folder, setFolder] = useState(ROOT);
  const [screen, setScreen] = useState<Screen>({ kind: 'list' });

  useEffect(() => {
    if (!drive.ready) return;
    if (folder !== ROOT && (!tree.entries.has(folder) || tree.inTrash(folder))) setFolder(ROOT);
    if ((screen.kind === 'file' || screen.kind === 'move') && !tree.entries.has(screen.id))
      setScreen({ kind: 'list' });
  }, [drive.ready, folder, tree, screen]);

  const ask = (title: string, initial: string, done: (v: string) => void) =>
    void promptText(title, undefined, initial).then((v) => v?.trim() && done(v));

  const actions = (e: Entry) =>
    void actionSheet(e.name, [
      { text: 'Rename' },
      { text: 'Move' },
      { text: 'Move to Trash', destructive: true },
    ]).then((i) => {
      if (i === 0)
        ask(
          'Rename',
          e.name,
          (name) => void drive.act(() => rename(w.data, space, e.doc, name), [e.doc]),
        );
      if (i === 1) setScreen({ kind: 'move', id: e.id });
      if (i === 2) void drive.act(() => setTrashed(w.data, space, e.doc, true), [e.doc]);
    });

  if (screen.kind === 'file') {
    const e = drive.byId(screen.id);
    if (e)
      return (
        <FileScreen
          e={e}
          drive={drive}
          w={w}
          space={space}
          back={() => setScreen({ kind: 'list' })}
          onMove={() => setScreen({ kind: 'move', id: e.id })}
          onRename={() =>
            ask(
              'Rename',
              e.name,
              (name) => void drive.act(() => rename(w.data, space, e.doc, name), [e.doc]),
            )
          }
        />
      );
  }
  if (screen.kind === 'move' && drive.byId(screen.id))
    return (
      <MoveScreen
        drive={drive}
        id={screen.id}
        back={() => setScreen({ kind: 'list' })}
        onMove={(target) => {
          const id = screen.id;
          setScreen({ kind: 'list' });
          void drive.act(async () => {
            await move(w.data, space, tree, id, target);
            await drive.refresh(entryDoc(id));
          });
        }}
      />
    );
  if (screen.kind === 'import')
    return (
      <ImportScreen
        w={w}
        space={space}
        drive={drive}
        into={folder}
        intoName={folder === ROOT ? 'My Drive' : (tree.entries.get(folder)?.name ?? 'My Drive')}
        back={() => setScreen({ kind: 'list' })}
      />
    );

  const trash = screen.kind === 'trash';
  const shown = trash ? tree.trash() : tree.children(folder);
  const path = tree.path(folder);
  return (
    <ScrollView style={s.page} contentContainerStyle={s.content}>
      <View style={s.rowBetween}>
        <Text accessibilityRole="header" style={[s.title, { flexShrink: 1 }]} numberOfLines={2}>
          {trash ? 'Trash' : path.length ? path[path.length - 1].name : 'Drive'}
        </Text>
        <Text style={s.muted}>{syncLabel(drive.net)}</Text>
      </View>
      {drive.gone && (
        <Pressable onPress={drive.clearGone} style={s.notice}>
          <Text style={s.noticeText}>An item was deleted on another device. Tap to dismiss.</Text>
        </Pressable>
      )}
      {[...drive.revived].map((doc) => (
        <Pressable key={doc} onPress={() => drive.dismissRevived(doc)} style={s.notice}>
          <Text style={s.noticeText}>
            Restored “{drive.get(doc)?.name ?? 'an item'}”: it was edited on another device while it
            was being deleted. Tap to dismiss.
          </Text>
        </Pressable>
      ))}
      <View style={s.row}>
        {trash ? (
          <Btn text="Back to My Drive" press={() => setScreen({ kind: 'list' })}>
            <ArrowLeft size={16} color={p.ink} />
          </Btn>
        ) : (
          <>
            {folder !== ROOT && (
              <Btn
                text={path.length > 1 ? path[path.length - 2].name : 'My Drive'}
                press={() => setFolder(tree.parent.get(folder) ?? ROOT)}
              >
                <ArrowLeft size={16} color={p.ink} />
              </Btn>
            )}
            <Btn
              text="Folder"
              press={() =>
                ask(
                  'New folder',
                  'Untitled folder',
                  (name) =>
                    void drive.act(async () =>
                      drive.refresh(await createFolder(w, space, name, folder)),
                    ),
                )
              }
            >
              <FolderPlus size={16} color={p.ink} />
            </Btn>
            <Btn text="Import" primary press={() => setScreen({ kind: 'import' })}>
              <Inbox size={16} color="white" />
            </Btn>
            <Btn quiet press={() => setScreen({ kind: 'trash' })}>
              <Trash2 size={18} color={p.muted} />
            </Btn>
          </>
        )}
      </View>
      {!drive.ready && <Text style={s.muted}>Loading…</Text>}
      {drive.ready && !shown.length && (
        <EmptyState id="drive">
          {trash ? 'Trash is empty.' : 'No files here yet. Import one, or add files on your Mac.'}
        </EmptyState>
      )}
      <View style={s.list}>
        {shown.map((e) => (
          <Pressable
            key={e.id}
            accessibilityRole="button"
            accessibilityLabel={`${e.name}${e.kind === 'file' ? ', ' + availabilityLabel(drive.status(e)) : ', folder'}`}
            onPress={() => {
              if (trash) return;
              if (e.kind === 'folder') setFolder(e.id);
              else setScreen({ kind: 'file', id: e.id });
            }}
            onLongPress={() => !trash && actions(e)}
            style={({ pressed }) => [s.item, pressed && { backgroundColor: '#eef4f0' }]}
          >
            <EntryIcon e={e} />
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={s.name} numberOfLines={1}>
                {e.name}
              </Text>
              <View style={s.row}>
                {e.kind === 'file' ? (
                  <>
                    <Badge a={drive.status(e)} kept={e.keep.includes(drive.me)} />
                    <Text style={s.small}>{e.current ? formatSize(e.current.size) : ''}</Text>
                    {e.conflicts.length > 0 && (
                      <Text style={s.warnSmall}>{e.conflicts.length} versions</Text>
                    )}
                  </>
                ) : (
                  <Text style={s.small}>{when(e.edited)}</Text>
                )}
              </View>
            </View>
            {trash ? (
              <View style={s.row}>
                <Btn
                  text="Restore"
                  quiet
                  press={() =>
                    void drive.act(() => setTrashed(w.data, space, e.doc, false), [e.doc])
                  }
                />
                <Btn
                  text="Delete"
                  quiet
                  press={() =>
                    Alert.alert(
                      'Delete forever?',
                      `“${e.name}” will be removed from every device.`,
                      [
                        { text: 'Cancel', style: 'cancel' },
                        {
                          text: 'Delete',
                          style: 'destructive',
                          onPress: () => {
                            const docs = [...tree.descendants(e.id)].map(entryDoc);
                            void drive.act(() => drive.deleteForever(docs));
                          },
                        },
                      ],
                    )
                  }
                />
              </View>
            ) : (
              <ChevronRight size={18} color={p.muted} />
            )}
          </Pressable>
        ))}
      </View>
      {!trash && <Text style={s.hint}>Touch and hold an item to rename, move or trash it.</Text>}
    </ScrollView>
  );
}

function EntryIcon({ e }: { e: Entry }) {
  if (e.kind === 'folder') return <Folder size={22} color="#168269" />;
  const mime = e.current?.mime ?? '';
  if (mime.startsWith('image/')) return <FileImage size={22} color={p.ink} />;
  if (mime === 'application/pdf' || mime.startsWith('text/'))
    return <FileText size={22} color={p.ink} />;
  return <FileIcon size={22} color={p.ink} />;
}

const tones: Record<string, { bg: string; fg: string }> = {
  local: { bg: '#e1f3ea', fg: '#0e5a45' },
  peer: { bg: '#e4eefa', fg: '#1d4f8a' },
  transferring: { bg: '#fff4dc', fg: '#6b4a00' },
  unavailable: { bg: '#f6e9e8', fg: '#84302a' },
  none: { bg: '#eef2ef', fg: '#3d514d' },
};
function Badge({ a, kept }: { a: Availability | null; kept: boolean }) {
  const t = tones[a?.state ?? 'none'] ?? tones.none;
  const Icon =
    a?.state === 'local'
      ? HardDrive
      : a?.state === 'peer'
        ? CloudDownload
        : a?.state === 'transferring' || a?.state === 'checking'
          ? LoaderCircle
          : CloudOff;
  return (
    <View style={[s.badge, { backgroundColor: t.bg }]}>
      <Icon size={13} color={t.fg} />
      <Text style={[s.badgeText, { color: t.fg }]}>{availabilityLabel(a)}</Text>
      {kept && <Pin size={12} color={t.fg} />}
    </View>
  );
}

function revLabel(rev: Revision, me: string) {
  return `${formatSize(rev.size)} · ${when(rev.at)} · from ${deviceLabel(rev.by, me)}`;
}

type Opened =
  | { kind: 'loading' }
  | { kind: 'error'; text: string }
  | { kind: 'image'; uri: string }
  | { kind: 'text'; text: string }
  | { kind: 'file'; path: string; pdf: boolean; mime: string };

function FileScreen({
  e,
  drive,
  w,
  space,
  back,
  onMove,
  onRename,
}: {
  e: Entry;
  drive: Drive;
  w: Workspace;
  space: string;
  back: () => void;
  onMove: () => void;
  onRename: () => void;
}) {
  const [revId, setRevId] = useState<string | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  const rev = e.revisions.find((r) => r.id === revId) ?? e.current;
  const a = drive.status(e, rev);
  const kept = e.keep.includes(drive.me);
  const { open } = drive;

  const show = useCallback(
    async (target: Revision) => {
      setOpened({ kind: 'loading' });
      try {
        const bytes = await open(e, target);
        const kind = sniff(bytes);
        if (kind.kind === 'image')
          setOpened({ kind: 'image', uri: `data:${kind.mime};base64,${fromByteArray(bytes)}` });
        else if (kind.kind === 'text')
          setOpened({ kind: 'text', text: decodeText(bytes, 100_000) });
        else {
          // Quick Look and other apps open a file, so write a temporary copy in a
          // folder named by hash, under the file's name (shown when shared or saved).
          const dir = `${OPEN_DIR}/${target.hash.slice(0, 16)}`;
          await FS.mkdir(dir);
          const name = cleanName(e.name, 'File');
          const file =
            kind.kind === 'pdf' && !/\.pdf$/i.test(name) ? `${name}.pdf` : name;
          const path = `${dir}/${file}`;
          if (!(await FS.exists(path))) await FS.writeFile(path, fromByteArray(bytes), 'base64');
          setOpened({ kind: 'file', path, pdf: kind.kind === 'pdf', mime: kind.mime });
          await preview(path, e.name, kind.mime);
        }
      } catch (err) {
        setOpened({
          kind: 'error',
          text: err instanceof Error ? err.message : 'Could not open the file.',
        });
      }
    },
    [open, e],
  );
  // A different revision closes the open preview.
  useEffect(() => setOpened(null), [rev?.id]);

  const newVersion = async () => {
    const [f] = await pickFiles(false);
    if (!f) return;
    try {
      await drive.act(async () => {
        checkSize(f.name, await sizeOf(f));
        const bytes = toByteArray(await FS.readFile(f.path, 'base64'));
        await addRevision(w, space, e, { bytes, name: f.name, mime: f.mime ?? guessMime(f.name) });
        setRevId(null);
      }, [e.doc]);
    } finally {
      discard(f);
    }
  };

  return (
    <ScrollView style={s.page} contentContainerStyle={s.content}>
      <Btn text="Back" quiet press={back}>
        <ArrowLeft size={16} color={p.accent} />
      </Btn>
      <Text style={s.title}>{e.name}</Text>
      <View style={s.panel}>
        <Badge a={a} kept={kept} />
        {a?.state === 'unavailable' && <Text style={s.muted}>{a.reason}</Text>}
        {a?.state === 'peer' && a.note && <Text style={s.muted}>{a.note}</Text>}
        {a?.state === 'transferring' && (
          <Text style={s.muted}>
            Asking {deviceLabel(a.holder, drive.me)}
            {a.direct ? ' over a direct link (over 1 MB)' : ''}.
          </Text>
        )}
        {rev && (a?.state === 'peer' || a?.state === 'unavailable') && (
          <Btn
            text={a.state === 'peer' && !a.note ? 'Download' : 'Retry'}
            press={() => void drive.act(() => drive.transfers.download(rev, holdersOf(e, rev)))}
          >
            <RefreshCw size={15} color={p.ink} />
          </Btn>
        )}
        <View style={s.rowBetween}>
          <Text style={s.body}>Keep on this device</Text>
          <Switch
            value={kept}
            accessibilityLabel="Keep on this device"
            onValueChange={(v) => void drive.act(() => drive.setKeep(e, v), [e.doc])}
          />
        </View>
        {!kept && drive.keepNote(e.doc) && <Text style={s.muted}>{drive.keepNote(e.doc)}</Text>}
      </View>

      {e.conflicts.length > 0 && (
        <View style={[s.panel, { backgroundColor: '#fffaf0', borderColor: '#f0d9aa' }]}>
          <View style={s.row}>
            <TriangleAlert size={16} color="#8a4b00" />
            <Text style={[s.body, { flex: 1 }]}>
              Replaced on two devices while apart. Both versions are kept.
            </Text>
          </View>
          {e.conflicts.map((r) => (
            <View key={r.id} style={{ gap: 6 }}>
              <Text style={s.small}>{revLabel(r, drive.me)}</Text>
              <View style={[s.row, { flexWrap: 'wrap' }]}>
                <Btn
                  text="Open"
                  press={() => {
                    setRevId(r.id);
                    void show(r);
                  }}
                />
                <Btn
                  text="Use this"
                  press={() => void drive.act(() => resolveConflict(w.data, space, e, r), [e.doc])}
                />
                <Btn
                  text="Keep as copy"
                  press={() =>
                    void drive.act(async () => {
                      await drive.refresh(
                        await saveAsCopy(w, space, e, r, `from ${deviceLabel(r.by, drive.me)}`),
                      );
                    }, [e.doc])
                  }
                />
              </View>
            </View>
          ))}
        </View>
      )}

      <View style={[s.row, { flexWrap: 'wrap' }]}>
        <Btn text="Open" primary disabled={!rev} press={() => rev && void show(rev)} />
        <Btn text="Rename" press={onRename} />
        <Btn text="Move" press={onMove} />
        <Btn
          text="New version"
          press={() =>
            void newVersion().catch(() => Alert.alert('New version', 'Could not open the Files picker.'))
          }
        >
          <Upload size={15} color={p.ink} />
        </Btn>
        <Btn
          text="Use in another app"
          disabled={!rev}
          press={() => rev && w.publish(assetSelected(e, rev, drive.me, a?.state === 'local'))}
        />
        <Btn
          text="Trash"
          press={() => {
            void drive.act(() => setTrashed(w.data, space, e.doc, true), [e.doc]);
            back();
          }}
        />
      </View>

      {opened && (
        <View style={s.panel}>
          {opened.kind === 'loading' && <Text style={s.muted}>Opening…</Text>}
          {opened.kind === 'error' && (
            <>
              <Text style={s.muted}>{opened.text}</Text>
              {rev && <Btn text="Try again" press={() => void show(rev)} />}
            </>
          )}
          {(opened.kind === 'image' || opened.kind === 'text' || opened.kind === 'file') && (
            <View style={s.row}>
              <ShieldCheck size={14} color="#0e5a45" />
              <Text style={[s.small, { color: '#0e5a45' }]}>
                Verified: the bytes match this version’s SHA-256.
              </Text>
            </View>
          )}
          {opened.kind === 'image' && (
            <Image
              source={{ uri: opened.uri }}
              style={s.image}
              resizeMode="contain"
              accessibilityLabel={e.name}
            />
          )}
          {opened.kind === 'text' && <Text style={s.mono}>{opened.text}</Text>}
          {opened.kind === 'file' && (
            <>
              <Text style={s.muted}>
                {opened.pdf
                  ? isIOS
                    ? `The PDF opens in Quick Look on this ${deviceNoun}.`
                    : 'The PDF opens in a PDF viewer on this phone.'
                  : isIOS
                    ? 'Opens in Quick Look when iOS can show this kind of file. Otherwise choose an app or Save to Files.'
                    : 'Opens in an app on this phone that can show this kind of file. Otherwise choose one to share it with.'}
              </Text>
              <View style={[s.row, { flexWrap: 'wrap' }]}>
                <Btn
                  text="Open again"
                  press={() =>
                    void preview(opened.path, e.name, opened.mime).catch(() =>
                      setOpened({ kind: 'error', text: isIOS ? 'Quick Look could not open the file.' : 'No app could open the file.' }),
                    )
                  }
                />
                <Btn text={isIOS ? 'Share or Save to Files' : 'Share'} press={() => void share(opened.path, e.name)} />
              </View>
            </>
          )}
        </View>
      )}

      <View style={s.panel}>
        <Text style={s.small}>Version: {rev ? revLabel(rev, drive.me) : '—'}</Text>
        <Text style={s.small}>
          Held by:{' '}
          {rev
            ? holdersOf(e, rev)
                .map((h) => deviceLabel(h, drive.me))
                .join(', ') || '—'
            : '—'}
        </Text>
        <Text style={s.small} selectable>
          SHA-256: {rev?.hash ?? '—'}
        </Text>
      </View>
      {e.revisions.length > 1 && (
        <View style={s.panel}>
          <Text style={s.head}>{e.revisions.length} versions</Text>
          {[...e.revisions].reverse().map((r) => (
            <View key={r.id} style={[s.rowBetween, { gap: 8 }]}>
              <Text style={[s.small, { flex: 1 }]}>
                {revLabel(r, drive.me)}
                {r.id === e.current?.id ? ' · current' : r.setAside ? ' · set aside' : ''}
              </Text>
              <Btn text="Open" quiet press={() => setRevId(r.id)} />
              {r.id !== e.current?.id && (
                <Btn
                  text="Restore"
                  quiet
                  press={() => void drive.act(() => restoreRevision(w, space, e, r), [e.doc])}
                />
              )}
            </View>
          ))}
        </View>
      )}
    </ScrollView>
  );
}

function MoveScreen({
  drive,
  id,
  back,
  onMove,
}: {
  drive: Drive;
  id: string;
  back: () => void;
  onMove: (target: string) => void;
}) {
  const e = drive.byId(id)!;
  const targets = useMemo(() => moveTargets(drive.tree, id), [drive.tree, id]);
  const current = drive.tree.parent.get(id) ?? ROOT;
  const option = (key: string, label: string, target: string) => (
    <Pressable
      key={key}
      accessibilityRole="button"
      disabled={current === target}
      onPress={() => onMove(target)}
      style={({ pressed }) => [s.item, { opacity: current === target ? 0.45 : pressed ? 0.7 : 1 }]}
    >
      {target === ROOT ? (
        <HardDrive size={20} color={p.ink} />
      ) : (
        <Folder size={20} color="#168269" />
      )}
      <Text style={[s.name, { flex: 1 }]}>{label}</Text>
    </Pressable>
  );
  return (
    <ScrollView style={s.page} contentContainerStyle={s.content}>
      <Btn text="Cancel" quiet press={back}>
        <ArrowLeft size={16} color={p.accent} />
      </Btn>
      <Text style={s.title}>Move “{e.name}”</Text>
      <View style={s.list}>
        {option('root', 'My Drive', ROOT)}
        {targets.map((t) => option(t.folder.id, t.label, t.folder.id))}
      </View>
    </ScrollView>
  );
}

type Incoming = { name: string; path: string; size: number };

function ImportScreen({
  w,
  space,
  drive,
  into,
  intoName,
  back,
}: {
  w: Workspace;
  space: string;
  drive: Drive;
  into: string;
  intoName: string;
  back: () => void;
}) {
  const [files, setFiles] = useState<Incoming[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [noteName, setNoteName] = useState('');
  const [note, setNote] = useState('');

  const scan = useCallback(async () => {
    try {
      await FS.mkdir(IMPORT_DIR);
      const items = await FS.readDir(IMPORT_DIR);
      setFiles(
        items
          .filter((i) => i.isFile() && !i.name.startsWith('.'))
          .map((i) => ({ name: i.name, path: i.path, size: Number(i.size) }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      );
    } catch {
      setFiles([]);
      setMessage('Could not read the Drive Import folder.');
    }
  }, []);
  useEffect(() => {
    void scan();
  }, [scan]);

  const add = async (f: Incoming) => {
    setBusy(f.path);
    setMessage(null);
    try {
      // Refuse before reading, so a large video is never loaded into memory.
      checkSize(f.name, f.size);
      const bytes = toByteArray(await FS.readFile(f.path, 'base64'));
      const doc = await importFile(
        w,
        space,
        { bytes, name: f.name, mime: guessMime(f.name) },
        into,
      );
      await drive.refresh(doc);
      setMessage(`Added “${cleanName(f.name)}” to ${intoName}.`);
    } catch (e) {
      setMessage(e instanceof DriveError ? e.message : `Could not add “${f.name}”.`);
    } finally {
      setBusy(null);
    }
  };

  // The Files picker: any file from On My iPhone, iCloud Drive or another provider.
  const choose = async () => {
    setMessage(null);
    let picked: PickedFile[];
    try {
      picked = await pickFiles(true);
    } catch {
      setMessage('Could not open the Files picker.');
      return;
    }
    if (!picked.length) return;
    setBusy('picker');
    const added: string[] = [];
    const problems: string[] = [];
    for (const f of picked) {
      try {
        // Refuse before reading, so a large video is never loaded into memory.
        checkSize(f.name, await sizeOf(f));
        const bytes = toByteArray(await FS.readFile(f.path, 'base64'));
        const doc = await importFile(
          w,
          space,
          { bytes, name: f.name, mime: f.mime ?? guessMime(f.name) },
          into,
        );
        await drive.refresh(doc);
        added.push(cleanName(f.name));
      } catch (e) {
        problems.push(e instanceof DriveError ? e.message : `Could not add “${f.name}”.`);
      } finally {
        discard(f);
      }
    }
    setBusy(null);
    setMessage(
      [
        added.length === 1
          ? `Added “${added[0]}” to ${intoName}.`
          : added.length
            ? `Added ${added.length} files to ${intoName}.`
            : '',
        ...problems,
      ]
        .filter(Boolean)
        .join(' '),
    );
  };

  const addNote = async () => {
    const name = cleanName(noteName || 'Note') + (/\.[a-z0-9]{1,8}$/i.test(noteName) ? '' : '.txt');
    setBusy('note');
    try {
      const doc = await importFile(
        w,
        space,
        { bytes: encodeText(note), name, mime: 'text/plain' },
        into,
      );
      await drive.refresh(doc);
      setMessage(`Added “${name}” to ${intoName}.`);
      setNote('');
      setNoteName('');
    } catch (e) {
      setMessage(e instanceof DriveError ? e.message : 'Could not add the text file.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <ScrollView
      style={s.page}
      contentContainerStyle={s.content}
      keyboardShouldPersistTaps="handled"
    >
      <Btn text="Done" quiet press={back}>
        <ArrowLeft size={16} color={p.accent} />
      </Btn>
      <Text style={s.title}>Import into {intoName}</Text>
      {message && (
        <View style={s.notice}>
          <Text style={s.noticeText}>{message}</Text>
        </View>
      )}
      <View style={s.panel}>
        <Text style={s.head}>Choose files</Text>
        <Text style={s.muted}>
          {isIOS
            ? 'Pick files from On My iPhone, iCloud Drive or another Files location. Files up to 8 MB.'
            : 'Pick files from this phone, Google Drive or another document provider. Files up to 8 MB.'}
        </Text>
        <Btn
          text={busy === 'picker' ? 'Adding…' : isIOS ? 'Choose from Files' : 'Choose files'}
          primary
          disabled={busy !== null}
          press={() => void choose()}
        >
          <Upload size={15} color="white" />
        </Btn>
      </View>
      {/* Android has no Files app view of the app's documents folder. */}
      {isIOS && (
        <View style={s.panel}>
          <Text style={s.head}>Drive Import folder</Text>
          <Text style={s.muted}>
            Or put files in Files → On My iPhone → Offline Suite → Drive Import, then tap one to add
            it. Files up to 8 MB.
          </Text>
          <Btn text="Refresh" press={() => void scan()}>
            <RefreshCw size={15} color={p.ink} />
          </Btn>
          {files === null && <Text style={s.muted}>Looking…</Text>}
          {files?.length === 0 && <Text style={s.muted}>The folder is empty.</Text>}
          {files?.map((f) => (
            <Pressable
              key={f.path}
              accessibilityRole="button"
              disabled={busy !== null}
              onPress={() => void add(f)}
              style={({ pressed }) => [
                s.item,
                { opacity: busy && busy !== f.path ? 0.5 : pressed ? 0.7 : 1 },
              ]}
            >
              <FileIcon size={20} color={p.ink} />
              <Text style={[s.name, { flex: 1 }]} numberOfLines={1}>
                {f.name}
              </Text>
              <Text style={f.size > 8 * 1024 * 1024 ? s.warnSmall : s.small}>
                {busy === f.path ? 'Adding…' : formatSize(f.size)}
              </Text>
            </Pressable>
          ))}
        </View>
      )}
      <View style={s.panel}>
        <Text style={s.head}>New text file</Text>
        <TextInput
          style={s.input}
          placeholder="Name, e.g. Packing.txt"
          value={noteName}
          onChangeText={setNoteName}
          maxLength={200}
        />
        <TextInput
          style={[s.input, { minHeight: 110, textAlignVertical: 'top' }]}
          placeholder="Text"
          multiline
          value={note}
          onChangeText={setNote}
        />
        <Btn
          text="Add text file"
          primary
          disabled={!note.trim() || busy !== null}
          press={() => void addNote()}
        />
      </View>
    </ScrollView>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: p.paper },
  content: { padding: 18, gap: 14, paddingBottom: 60 },
  title: { fontSize: 28, fontWeight: '700', color: p.ink, letterSpacing: -0.6 },
  head: { fontSize: 17, fontWeight: '600', color: p.ink },
  body: { fontSize: 15, color: p.ink },
  name: { fontSize: 16, fontWeight: '500', color: p.ink },
  muted: { fontSize: 14, color: p.muted, lineHeight: 20 },
  small: { fontSize: 12, color: p.muted },
  warnSmall: { fontSize: 12, color: '#8a4b00', fontWeight: '600' },
  hint: { fontSize: 12, color: p.muted, textAlign: 'center' },
  mono: { fontFamily: 'Menlo', fontSize: 12, color: p.ink },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    flexWrap: 'wrap',
  },
  panel: {
    backgroundColor: 'white',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: p.rule,
    padding: 14,
    gap: 10,
  },
  list: {
    backgroundColor: 'white',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: p.rule,
    overflow: 'hidden',
  },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: p.rule,
    minHeight: 56,
  },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    alignSelf: 'flex-start',
  },
  badgeText: { fontSize: 12, fontWeight: '500' },
  notice: {
    backgroundColor: '#eef5f1',
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: '#d3e3da',
  },
  noticeText: { fontSize: 14, color: p.ink },
  button: {
    justifyContent: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderColor: '#d5dfd9',
    backgroundColor: 'white',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    minHeight: 44,
  },
  buttonText: { fontSize: 15, color: p.ink, fontWeight: '500' },
  primary: {
    justifyContent: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: p.accent,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 9,
    minHeight: 44,
  },
  primaryText: { fontSize: 15, color: 'white', fontWeight: '600' },
  quiet: {
    justifyContent: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 6,
    paddingHorizontal: 4,
    minHeight: 36,
  },
  quietText: { fontSize: 15, color: p.accent, fontWeight: '500' },
  input: {
    borderWidth: 1,
    borderColor: '#d9e2dc',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    backgroundColor: 'white',
    color: p.ink,
  },
  image: { width: '100%', height: 320, borderRadius: 10, backgroundColor: '#f3f5f4' },
});
