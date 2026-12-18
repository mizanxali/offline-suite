import { EmptyState } from '@suite/ui/mobile';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AppState,
  Image,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { ChevronLeft, Globe, Pencil, RotateCcw, Share2, UserMinus, Users } from 'lucide-react-native';
import type { AppProps, Workspace } from '@suite/workspace';
import { fromByteArray } from '@suite/workspace/files';
import { palette as p, useWorkspace } from '@suite/ui';
import { pickAsset } from '@suite/workspace/pick';
import ContactPicker from '../../contacts/ios/ContactPicker';
import {
  connection,
  deviceName,
  useAddressNames,
  useBody,
  useImageSource,
  useReaderSync,
  useSharedSites,
  useSharing,
  useSite,
  useSites,
} from '../shared/hooks';
import { isAddress, type SharedSite } from '../shared/share';
import { imageMarkup, pageLinkMarkup, parse, safeHref, type Block, type Inline } from '../shared/markup';
import { IMAGE_MIMES, isImageMime, pageDoc, type Page, type SiteInfo } from '../shared/schema';
import type { SiteModel, SiteState } from '../shared/site';
import { setPageMeta } from '../shared/store';
import { arrange } from '../shared/tree';
import { deviceNoun } from '@suite/ui/native';

// iPhone screen. Reading the published site is the main job here: it works
// with the publishing Mac away once the release and its images are on the
// phone. Drafts can be edited and published too. Page text is rendered as
// React Native Text elements, never as HTML or in a web view.

const ACCENT = '#506bc1';

export default function SitesPhone({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  useEffect(() => {
    // Flush pending edits when the app leaves the foreground.
    const sub = AppState.addEventListener('change', (s) => {
      if (s !== 'active') void workspace.data.flushAll().catch(() => {});
    });
    return () => sub.remove();
  }, [workspace]);
  if (!state.space)
    return (
      <View style={s.page}>
        <View style={[s.panel, { margin: 18 }]}>
          <Text style={s.head}>Link this {deviceNoun} first</Text>
          <Text style={s.muted}>
            Sites are shared through the workspace you link with your Mac. Open Devices and scan the
            Mac’s link code, then come back.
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
  on,
  disabled,
  icon,
}: {
  text: string;
  press: () => void;
  on?: boolean;
  disabled?: boolean;
  icon?: ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={text}
      accessibilityState={{ selected: on, disabled }}
      disabled={disabled}
      onPress={press}
      hitSlop={6}
      style={({ pressed }) => [
        s.button,
        on && s.buttonOn,
        { opacity: disabled ? 0.45 : pressed ? 0.7 : 1 },
      ]}
    >
      {icon}
      <Text style={[s.buttonText, on && { color: 'white' }]}>{text}</Text>
    </Pressable>
  );
}

function Home({ w, space }: { w: Workspace; space: string }) {
  const ws = useWorkspace(w);
  const { sites, create } = useSites(w, space);
  const { shared } = useSharedSites(w, space);
  // Keeps reader spaces on the current release, including publishes from the Mac.
  useReaderSync(w, space);
  const [open, setOpen] = useState<string | null>(null);
  const [reading, setReading] = useState<string | null>(null);
  const key = (x: SharedSite) => x.space.id + '|' + x.site.id;
  const sharedOpen = shared?.find((x) => key(x) === reading);
  if (sharedOpen)
    return (
      <SharedScreen key={reading!} w={w} personal={space} shared={sharedOpen} back={() => setReading(null)} />
    );
  if (open && sites?.some((x) => x.id === open))
    return <SiteScreen key={open} w={w} space={space} site={open} back={() => setOpen(null)} />;
  return (
    <ScrollView style={s.page} contentContainerStyle={s.content}>
      <Text accessibilityRole="header" style={s.title}>Sites</Text>
      <Text style={s.muted}>{connection(ws).label}</Text>
      <View style={s.row}>
        <Btn
          text="Sample wiki"
          press={() =>
            void create({ title: 'Field station wiki', sample: true }).then(
              (id) => id && setOpen(id),
            )
          }
        />
        <Btn
          text="New site"
          press={() => void create({ title: 'Untitled site' }).then((id) => id && setOpen(id))}
        />
      </View>
      {!sites ? (
        <Text style={s.muted}>Opening sites…</Text>
      ) : !sites.length ? (
        <EmptyState id="sites">Create a site or explore the sample wiki.</EmptyState>
      ) : (
        sites.map((x) => (
          <Pressable
            key={x.id}
            accessibilityRole="button"
            onPress={() => setOpen(x.id)}
            style={({ pressed }) => [s.panel, { opacity: pressed ? 0.7 : 1 }]}
          >
            <Text style={s.head}>{x.title}</Text>
            <Text style={s.muted}>
              {x.current ? 'Published' : 'Draft only'}
              {x.readers.length ? ' · Shared with people' : ''}
            </Text>
          </Pressable>
        ))
      )}
      <Text style={[s.head, { marginTop: 14 }]}>Shared with me</Text>
      <Text style={s.muted} selectable>
        Your address, for someone who wants to share a site with you: {ws.address}
      </Text>
      {!!shared?.length && (
        <>
          {shared.map((x) => (
            <Pressable
              key={key(x)}
              accessibilityRole="button"
              accessibilityHint="Opens read only"
              onPress={() => setReading(key(x))}
              style={({ pressed }) => [s.panel, { opacity: pressed ? 0.7 : 1 }]}
            >
              <Text style={s.head}>{x.site.title}</Text>
              <Text style={s.muted}>
                Read only{x.space.name ? ` · ${x.space.name}` : ''}
                {x.member ? '' : ' · no longer shared'}
              </Text>
            </Pressable>
          ))}
        </>
      )}
    </ScrollView>
  );
}

/** A site another person shared with this iPhone: published versions only, read only. */
function SharedScreen({
  w,
  personal,
  shared,
  back,
}: {
  w: Workspace;
  personal: string;
  shared: SharedSite;
  back: () => void;
}) {
  const { model, state } = useSite(w, shared.space.id, shared.site.id, options);
  const name = useAddressNames(w, personal);
  const by = state?.view.shown?.by ?? state?.view.target?.release?.by;
  return (
    <View style={s.page}>
      <View style={s.top}>
        <Pressable accessibilityRole="button" accessibilityLabel="All sites" onPress={back} hitSlop={8}>
          <ChevronLeft size={24} color={p.ink} />
        </Pressable>
        <Text style={[s.head, { flex: 1 }]} numberOfLines={1}>
          {state?.site?.title ?? shared.site.title}
        </Text>
        <Text style={s.badge}>Read only</Text>
      </View>
      <Text style={[s.muted, { paddingHorizontal: 18, paddingTop: 8 }]}>
        Shared with you{by ? ` by ${name(by)}` : ''}
        {shared.space.name ? ` in “${shared.space.name}”` : ''}
        {shared.member ? '' : '. You are no longer in this space: later versions will not arrive.'}
      </Text>
      {!model || !state?.ready ? (
        <Text style={[s.muted, { padding: 18 }]}>Opening the site…</Text>
      ) : (
        <Reader w={w} model={model} state={state} />
      )}
    </View>
  );
}

const options = {};

function SiteScreen({
  w,
  space,
  site,
  back,
}: {
  w: Workspace;
  space: string;
  site: string;
  back: () => void;
}) {
  const { model, state } = useSite(w, space, site, options);
  const [mode, setMode] = useState<'read' | 'edit' | 'share'>('read');
  return (
    <View style={s.page}>
      <View style={s.top}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="All sites"
          onPress={back}
          hitSlop={8}
        >
          <ChevronLeft size={24} color={p.ink} />
        </Pressable>
        <Text style={[s.head, { flex: 1 }]} numberOfLines={1}>
          {state?.site?.title ?? 'Site'}
        </Text>
        <Btn
          text="Read"
          on={mode === 'read'}
          press={() => setMode('read')}
          icon={<Globe size={14} color={mode === 'read' ? 'white' : p.ink} />}
        />
        <Btn
          text="Edit"
          on={mode === 'edit'}
          press={() => setMode('edit')}
          icon={<Pencil size={14} color={mode === 'edit' ? 'white' : p.ink} />}
        />
        <Btn
          text="Share"
          on={mode === 'share'}
          press={() => setMode('share')}
          icon={<Share2 size={14} color={mode === 'share' ? 'white' : p.ink} />}
        />
      </View>
      {!model || !state?.ready ? (
        <Text style={[s.muted, { padding: 18 }]}>Opening the site…</Text>
      ) : !state.site ? (
        <Text style={[s.muted, { padding: 18 }]}>This site is not on this device any more.</Text>
      ) : mode === 'read' ? (
        <Reader w={w} model={model} state={state} />
      ) : mode === 'share' ? (
        <ShareScreen w={w} space={space} site={state.site} />
      ) : (
        <Editor w={w} space={space} model={model} state={state} />
      )}
    </View>
  );
}

// ---- share with a person ------------------------------------------------

function ShareScreen({ w, space, site }: { w: Workspace; space: string; site: SiteInfo }) {
  const { readers, spaces, task, share, remove, stop } = useSharing(w, space, site);
  const name = useAddressNames(w, space);
  const me = w.snapshot().address;
  const [target, setTarget] = useState<string | null>(null);
  const [address, setAddress] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const choices = [
    ...(readers ?? []).filter((r) => r.members),
    ...spaces
      .filter((x) => !site.readers.includes(x.id))
      .map((x) => ({ id: x.id, name: x.name ?? 'Group space', members: x.members })),
  ];
  const into = target ?? choices[0]?.id ?? '';
  const peer = address.trim();
  const working = task.phase === 'working';
  if (picking)
    return (
      <ContactPicker
        workspace={w}
        title="Share with"
        requireAddress
        publish={false}
        onCancel={() => setPicking(false)}
        onPick={(e) => {
          setPicking(false);
          setAddress(e.address);
          setPicked(e.displayName);
        }}
      />
    );
  const go = () =>
    void share(
      into ? { space: into, peer } : { name: `${site.title} readers`, peer },
      picked ?? undefined,
    )?.then(() => {
      setAddress('');
      setPicked(null);
    });
  return (
    <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
      <Text style={s.head}>Share with a person</Text>
      <Text style={s.muted}>
        They see published versions only, never your drafts, and every later publish reaches them.
        Keep their device nearby on the same Wi-Fi while you invite it.
      </Text>
      {!site.current ? (
        <Text style={s.error}>Publish the site first.</Text>
      ) : (
        <View style={s.panel}>
          <Text style={s.muted}>Reader space</Text>
          <View style={s.row}>
            {choices.map((c) => (
              <Btn key={c.id} text={c.name} on={into === c.id} press={() => setTarget(c.id)} />
            ))}
            <Btn text="New reader space" on={!into} press={() => setTarget('')} />
          </View>
          <Text style={[s.muted, { marginTop: 6 }]}>Person’s device address</Text>
          <TextInput
            accessibilityLabel="Device address"
            style={s.titleInput}
            value={address}
            placeholder="off1…"
            autoCapitalize="none"
            autoCorrect={false}
            onChangeText={(v) => {
              setAddress(v);
              setPicked(null);
            }}
          />
          {!!picked && <Text style={s.muted}>{picked}</Text>}
          <View style={[s.row, { marginTop: 8 }]}>
            <Btn
              text="Choose from Contacts"
              press={() => setPicking(true)}
              icon={<Users size={14} color={p.ink} />}
            />
            <Btn
              text={working ? 'Sharing…' : 'Share'}
              disabled={working || !isAddress(peer)}
              press={go}
              icon={<Share2 size={14} color={p.ink} />}
            />
          </View>
          {!!task.message && (
            <Text style={task.phase === 'failed' ? s.error : s.muted}>{task.message}</Text>
          )}
        </View>
      )}
      <Text style={[s.head, { marginTop: 10 }]}>Shared with</Text>
      {!readers ? (
        <Text style={s.muted}>Loading…</Text>
      ) : !readers.length ? (
        <Text style={s.muted}>Nobody yet.</Text>
      ) : (
        readers.map((r) => (
          <View key={r.id} style={s.panel}>
            <View style={s.row}>
              <Text style={[s.text, { flex: 1 }]}>{r.name}</Text>
              <Btn text="Stop updating" disabled={working} press={() => void stop(r.id)} />
            </View>
            {!r.members ? (
              <Text style={s.muted}>
                Managed by the device that created this space. It updates the readers when Sites is
                open there.
              </Text>
            ) : r.members.filter((m) => m !== me).length === 0 ? (
              <Text style={s.muted}>No one else is in this space.</Text>
            ) : (
              r.members
                .filter((m) => m !== me)
                .map((m) => (
                  <View key={m} style={s.row}>
                    <Text style={[s.text, { flex: 1 }]} numberOfLines={1}>
                      {name(m)}
                    </Text>
                    <Btn
                      text="Remove"
                      disabled={working}
                      press={() => void remove(r.id, m, name(m))}
                      icon={<UserMinus size={14} color={p.ink} />}
                    />
                  </View>
                ))
            )}
          </View>
        ))
      )}
    </ScrollView>
  );
}

// ---- content ------------------------------------------------------------

const dataUri = (mime: string) => (bytes: Uint8Array) =>
  isImageMime(mime) ? `data:${mime};base64,${fromByteArray(bytes)}` : null;

function SiteImage({
  w,
  model,
  hash,
  alt,
  mime,
}: {
  w: Workspace;
  model: SiteModel;
  hash: string;
  alt: string;
  mime: string;
}) {
  const ws = useWorkspace(w);
  const a = model.availability(hash);
  const toSource = useMemo(() => dataUri(mime), [mime]);
  const src = useImageSource(model, hash, a.status === 'local', toSource);
  if (src)
    return (
      <View style={{ marginVertical: 10 }}>
        <Image
          source={{ uri: src }}
          accessibilityLabel={alt}
          style={s.image}
          resizeMode="contain"
        />
        {!!alt && <Text style={s.caption}>{alt}</Text>}
      </View>
    );
  return (
    <View style={s.missing} accessibilityLabel={alt || 'Image'}>
      <Text style={s.muted}>
        {isImageMime(mime)
          ? model.describe(hash, (x) => deviceName(ws, x))
          : 'Unsupported image type'}
      </Text>
      {(a.status === 'unavailable' || a.status === 'peer') && (
        <Btn
          text={a.status === 'peer' ? 'Download' : 'Retry'}
          press={() => void model.retry(hash)}
          icon={<RotateCcw size={14} color={p.ink} />}
        />
      )}
    </View>
  );
}

function Inlines({
  inlines,
  onPage,
  hasPage,
}: {
  inlines: Inline[];
  onPage: (id: string) => void;
  hasPage: (id: string) => boolean;
}) {
  return (
    <>
      {inlines.map((x, i) => {
        if (x.t === 'text') return x.text;
        if (x.t === 'strong')
          return (
            <Text key={i} style={{ fontWeight: '700' }}>
              {x.text}
            </Text>
          );
        const to = x.to;
        if (to.kind === 'page' && hasPage(to.id))
          return (
            <Text key={i} accessibilityRole="link" style={s.link} onPress={() => onPage(to.id)}>
              {x.text}
            </Text>
          );
        const href = to.kind === 'url' ? safeHref(to.href) : null;
        if (href)
          return (
            <Text
              key={i}
              accessibilityRole="link"
              style={s.link}
              onPress={() => void Linking.openURL(href).catch(() => {})}
            >
              {x.text}
            </Text>
          );
        return (
          <Text key={i} style={s.broken}>
            {x.text}
          </Text>
        );
      })}
    </>
  );
}

function Content({
  body,
  onPage,
  hasPage,
  image,
}: {
  body: string;
  onPage: (id: string) => void;
  hasPage: (id: string) => boolean;
  image: (hash: string, alt: string) => ReactNode;
}) {
  const blocks: Block[] = useMemo(() => parse(body), [body]);
  const props = { onPage, hasPage };
  return (
    <View>
      {blocks.map((b, i) => {
        switch (b.t) {
          case 'heading':
            return (
              <Text
                key={i}
                accessibilityRole="header"
                style={[s.text, b.level === 1 ? s.h1 : b.level === 2 ? s.h2 : s.h3]}
              >
                <Inlines inlines={b.inlines} {...props} />
              </Text>
            );
          case 'paragraph':
            return (
              <Text key={i} style={[s.text, s.para]}>
                <Inlines inlines={b.inlines} {...props} />
              </Text>
            );
          case 'list':
            return (
              <View key={i} style={s.para}>
                {b.items.map((item, j) => (
                  <Text key={j} style={s.text}>
                    {'•  '}
                    <Inlines inlines={item} {...props} />
                  </Text>
                ))}
              </View>
            );
          case 'image':
            return <View key={i}>{image(b.hash, b.alt)}</View>;
          case 'divider':
            return <View key={i} style={s.rule} />;
        }
      })}
    </View>
  );
}

function mimeOf(state: SiteState, hash: string) {
  const own = state.site?.assets[hash]?.mime;
  if (own) return own;
  for (const r of state.releases) for (const x of r.assets) if (x.hash === hash) return x.mime;
  return '';
}

// ---- reader -------------------------------------------------------------

function Reader({ w, model, state }: { w: Workspace; model: SiteModel; state: SiteState }) {
  const ws = useWorkspace(w);
  const shown = state.view.shown;
  const target = state.view.target;
  const [at, setAt] = useState<string | null>(null);
  const tree = useMemo(() => (shown ? arrange(shown.pages) : []), [shown]);
  const pageId = shown && shown.pages.some((x) => x.id === at) ? at! : (shown?.home ?? null);
  const entry = shown?.pages.find((x) => x.id === pageId);
  const snap = entry ? state.snapshots.get(entry.snap) : null;
  return (
    <ScrollView contentContainerStyle={s.content}>
      {target && !state.view.upToDate && (
        <View style={s.banner}>
          <Text style={s.text}>
            {target.release
              ? `Version ${target.release.number} is arriving`
              : 'A new version is arriving'}
            {target.assetsMissing.length > 0
              ? ` (${model.describe(target.assetsMissing[0].hash, (x) => deviceName(ws, x))})`
              : ''}
            . {shown ? `Showing version ${shown.number}.` : 'Nothing complete is here yet.'}
          </Text>
          {target.assetsMissing.length > 0 && (
            <Btn text="Fetch now" press={() => void model.fetchMissing()} />
          )}
        </View>
      )}
      {!shown ? (
        <Text style={s.muted}>
          {target
            ? 'Waiting for the published version to arrive from your Mac.'
            : 'Not published yet. Publish it on the Mac or from Edit.'}
        </Text>
      ) : (
        <>
          <Text style={s.muted}>
            Version {shown.number} · {connection(ws).label}
          </Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ marginVertical: 10 }}
            contentContainerStyle={{ gap: 6 }}
          >
            {tree.map((x) => (
              <Btn
                key={x.id}
                text={(x.depth ? '› ' : '') + x.title}
                on={x.id === pageId}
                press={() => setAt(x.id)}
              />
            ))}
          </ScrollView>
          <View style={s.panel}>
            {snap ? (
              <Content
                body={snap.body}
                onPage={setAt}
                hasPage={(id) => shown.pages.some((x) => x.id === id)}
                image={(hash, alt) => (
                  <SiteImage w={w} model={model} hash={hash} alt={alt} mime={mimeOf(state, hash)} />
                )}
              />
            ) : (
              <Text style={s.muted}>This page has not arrived yet.</Text>
            )}
          </View>
        </>
      )}
    </ScrollView>
  );
}

// ---- editor -------------------------------------------------------------

function Editor({
  w,
  space,
  model,
  state,
}: {
  w: Workspace;
  space: string;
  model: SiteModel;
  state: SiteState;
}) {
  const site = state.site!;
  const [chosen, setChosen] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const page =
    state.tree.find((x) => x.id === chosen) ??
    state.tree.find((x) => x.id === site.home) ??
    state.tree[0] ??
    null;
  const publish = () =>
    void model
      .publish()
      .then((m) => setNotice(`Published version ${m.number}.`))
      .catch((e) => setNotice((e as Error).message));
  return (
    <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
      <View style={s.row}>
        <Text style={[s.muted, { flex: 1 }]}>
          {!state.view.target
            ? 'Not published yet'
            : state.dirty
              ? 'The draft has unpublished changes'
              : 'Published version is up to date'}
        </Text>
        <Btn
          text="Publish"
          disabled={!state.dirty || state.check.problems.length > 0}
          press={publish}
        />
      </View>
      {notice && <Text style={s.muted}>{notice}</Text>}
      {state.check.problems.map((x) => (
        <Text key={x} style={s.error}>
          {x}
        </Text>
      ))}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={{ marginVertical: 10 }}
        contentContainerStyle={{ gap: 6 }}
      >
        {state.tree.map((x) => (
          <Btn
            key={x.id}
            text={(x.depth ? '› ' : '') + x.title}
            on={x.id === page?.id}
            press={() => setChosen(x.id)}
          />
        ))}
      </ScrollView>
      {page && (
        <PageEditor key={page.id} w={w} space={space} model={model} state={state} page={page} />
      )}
    </ScrollView>
  );
}

function PageEditor({
  w,
  space,
  model,
  state,
  page,
}: {
  w: Workspace;
  space: string;
  model: SiteModel;
  state: SiteState;
  page: Page;
}) {
  const site = state.site!;
  const { editor, state: body } = useBody(w, space, pageDoc(site.id, page.id));
  const [title, setTitle] = useState<string | null>(null);
  const saveTitle = () => {
    if (title !== null && title.trim() !== page.title)
      void setPageMeta(w.data, space, site.id, page.id, { title })
        .then(() => model.touch(page.id))
        .catch(() => w.report('Could not rename the page.'));
    setTitle(null);
  };
  const others = state.tree.filter((x) => x.id !== page.id);
  const latest = useRef(body.text);
  latest.current = body.text;
  const [problem, setProblem] = useState<string | null>(null);
  // The shell's picker opens as a sheet over Sites; this page stays open underneath.
  const choose = async () => {
    setProblem(null);
    try {
      const asset = await pickAsset(w, { accept: [...IMAGE_MIMES], title: 'Insert an image' });
      if (!asset) return;
      const ref = await model.addAsset(asset);
      const text = latest.current;
      const gap = !text ? '' : text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n';
      editor?.change(text + gap + imageMarkup(ref.name.replace(/\.[^.]+$/, ''), ref.hash) + '\n\n');
    } catch (err) {
      setProblem((err as Error).message);
    }
  };
  return (
    <View style={s.panel}>
      <TextInput
        accessibilityLabel="Page title"
        style={s.titleInput}
        value={title ?? page.title}
        onChangeText={setTitle}
        onBlur={saveTitle}
      />
      <TextInput
        accessibilityLabel="Page text"
        style={s.body}
        multiline
        editable={!!editor?.ready}
        value={body.text}
        onChangeText={(v) => editor?.change(v)}
        onBlur={() => void editor?.flush()}
        textAlignVertical="top"
      />
      <Text style={s.muted}>
        {body.save === 'saving'
          ? 'Saving…'
          : body.save === 'error'
            ? 'Not saved'
            : `Saved on this ${deviceNoun}`}
      </Text>
      {body.tooLong && <Text style={s.error}>Pages are limited to 8,000 characters.</Text>}
      <View style={[s.row, { marginTop: 8 }]}>
        <Btn text="Choose from Drive/Photos" disabled={!editor?.ready} press={() => void choose()} />
      </View>
      {problem && <Text style={s.error}>{problem}</Text>}
      {others.length > 0 && (
        <>
          <Text style={[s.muted, { marginTop: 8 }]}>Add a link to</Text>
          <View style={s.row}>
            {others.map((x) => (
              <Btn
                key={x.id}
                text={x.title}
                press={() =>
                  editor?.change(
                    body.text +
                      (body.text.endsWith('\n') || !body.text ? '' : ' ') +
                      pageLinkMarkup(x.title, x.id),
                  )
                }
              />
            ))}
          </View>
        </>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: p.paper },
  content: { padding: 18, paddingBottom: 60, gap: 8 },
  top: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderColor: p.rule,
  },
  title: { fontSize: 28, fontWeight: '700', color: p.ink },
  head: { fontSize: 17, fontWeight: '600', color: p.ink },
  text: { fontSize: 16, lineHeight: 23, color: p.ink },
  muted: { fontSize: 14, color: p.muted },
  error: { fontSize: 14, color: '#b3261e' },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  panel: {
    backgroundColor: 'white',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: p.rule,
    padding: 14,
    gap: 6,
  },
  banner: {
    backgroundColor: '#fff4dc',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#ecd4a0',
    padding: 10,
    gap: 6,
  },
  button: {
    justifyContent: 'center',
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 99,
    borderWidth: 1,
    borderColor: p.rule,
    backgroundColor: 'white',
  },
  buttonOn: { backgroundColor: ACCENT, borderColor: ACCENT },
  badge: {
    fontSize: 12,
    fontWeight: '600',
    color: ACCENT,
    backgroundColor: '#eef1fb',
    borderRadius: 99,
    paddingHorizontal: 10,
    paddingVertical: 3,
    overflow: 'hidden',
  },
  buttonText: { fontSize: 14, color: p.ink },
  h1: { fontSize: 24, lineHeight: 30, fontWeight: '700', marginTop: 6, marginBottom: 8 },
  h2: { fontSize: 19, lineHeight: 25, fontWeight: '700', marginTop: 12, marginBottom: 6 },
  h3: { fontSize: 16, fontWeight: '700', marginTop: 10, marginBottom: 4 },
  para: { marginBottom: 10 },
  link: { color: ACCENT, textDecorationLine: 'underline' },
  broken: { color: p.muted, textDecorationLine: 'line-through' },
  rule: { height: 1, backgroundColor: p.rule, marginVertical: 14 },
  image: { width: '100%', aspectRatio: 2, borderRadius: 8, backgroundColor: '#eef1fb' },
  caption: { fontSize: 13, color: p.muted, marginTop: 4 },
  missing: {
    minHeight: 90,
    borderRadius: 8,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: p.rule,
    backgroundColor: '#f6f7f9',
    padding: 12,
    gap: 8,
    justifyContent: 'center',
    marginVertical: 10,
  },
  titleInput: {
    fontSize: 17,
    fontWeight: '600',
    color: p.ink,
    borderBottomWidth: 1,
    borderColor: p.rule,
    paddingVertical: 6,
  },
  body: {
    minHeight: 220,
    fontSize: 15,
    lineHeight: 21,
    color: p.ink,
    fontFamily: 'Menlo',
    paddingVertical: 8,
  },
});
