import { EmptyState } from '@suite/ui/mobile';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AppState,
  KeyboardAvoidingView,
  PanResponder,
  PermissionsAndroid,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
} from 'react-native';
import Svg, { Circle, G, Path, Text as SvgText } from 'react-native-svg';
import Geolocation from '@react-native-community/geolocation';
import { ArrowLeftRight, Footprints, MapPin, Navigation, Radio, Search, Star, Trash2, X } from 'lucide-react-native';
import type { AppProps, Workspace } from '@suite/workspace';
import { palette as p, short, useWorkspace } from '@suite/ui';
import { defaultPack, poiById } from '../shared/region';
import { ROAD_CLASSES, ROAD_TUNNEL, pathData, type LatLon, type Pack, type Point } from '../shared/pack';
import { clamp, fit, frame, scaleBar, toScreen, toWorld, viewBox, zoomAt, type Camera, type Size } from '../shared/camera';
import { distance, formatAge, formatDistance, formatLatLon, formatWalk } from '../shared/geo';
import {
  BUILDINGS_FROM,
  mapColors,
  placeLabels,
  poiAt,
  roadStyle,
  roadWidth,
  showRoad,
  type Label,
} from '../shared/style';
import { search, type Hit } from '../shared/search';
import { createPlace, createRoute, editText, movePlace, removeAnnotation, setPlaceColor, setStarred } from '../shared/places';
import { pinColors, placeTitle, routeColors, routeTitle, type PinColor, type Place, type RouteLine } from '../shared/schema';
import { byLabel, computePlan, describePoint, endFor, planTitle, poiDetail, type End, type Plan, type Selection } from '../shared/plan';
import { syncLabel, useAnnotations, useLiveLocation, useSharedText, type Annotations, type Live, type Locator } from '../shared/useMaps';
import { deviceNoun } from '@suite/ui/native';

// Device position from @react-native-community/geolocation: Core Location on
// iPhone, Android's location manager on Android. It works without a network:
// GPS needs only the sky, and Wi-Fi positioning uses the OS's on-device cache
// where it has one. Permission is When In Use (while using the app), asked the
// first time live location starts. Watching stops when sharing ends.
const LOCATION_OFF =
  'Location access is off for Offline Suite. Turn it on in Settings, or tap the map to share a spot instead.';

// True while Android's location permission dialog is up. The dialog pauses
// the activity, which would otherwise read as leaving the app and end sharing.
let askingLocation = false;

const phoneLocator: Locator = {
  watch(onPos, onError) {
    Geolocation.setRNConfiguration({ skipPermissionRequests: false, authorizationLevel: 'whenInUse', enableBackgroundLocationUpdates: false });
    // Android: ask first and watch once granted. Watching straight away fails
    // while the permission dialog is still up.
    if (Platform.OS === 'android') {
      let stop: (() => void) | null = null;
      let ended = false;
      askingLocation = true;
      void PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION)
        .finally(() => {
          askingLocation = false;
        })
        .then(
          (r) => {
            if (ended) return;
            if (r === PermissionsAndroid.RESULTS.GRANTED) stop = watchNow(onPos, onError);
            else onError(LOCATION_OFF);
          },
          () => onError(LOCATION_OFF),
        );
      return () => {
        ended = true;
        stop?.();
      };
    }
    return watchNow(onPos, onError);
  },
};

function watchNow(onPos: Parameters<Locator['watch']>[0], onError: Parameters<Locator['watch']>[1]) {
  const id = Geolocation.watchPosition(
    (pos) => onPos({ lat: pos.coords.latitude, lon: pos.coords.longitude }, pos.coords.accuracy ?? null),
    (e) =>
      onError(
        e.code === e.PERMISSION_DENIED
          ? LOCATION_OFF
          : `No position from this ${deviceNoun} yet. Tap the map to share a spot instead.`,
      ),
    { enableHighAccuracy: true, distanceFilter: 5, maximumAge: 10_000, timeout: 30_000 },
  );
  return () => Geolocation.clearWatch(id);
}

export default function MapsPhone({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <View style={s.page}>
        <View style={[s.panel, { margin: 18 }]}>
          <Text style={s.head}>Link this {deviceNoun} first</Text>
          <Text style={s.muted}>
            Maps keeps saved places and routes in the workspace you share with your Mac. Open Devices and scan the
            Mac’s link code, then come back.
          </Text>
          <Btn text="Back" press={onClose} />
        </View>
      </View>
    );
  return <MapScreen key={state.space} w={workspace} space={state.space} />;
}

function Btn({
  text,
  press,
  quiet,
  danger,
  children,
}: {
  text?: string;
  press: () => void;
  quiet?: boolean;
  danger?: boolean;
  children?: ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={text}
      onPress={press}
      hitSlop={6}
      style={({ pressed }) => [quiet || danger ? s.quiet : s.button, { opacity: pressed ? 0.7 : 1 }]}
    >
      {children}
      {text !== undefined && (
        <Text style={quiet ? s.quietText : danger ? s.dangerText : s.buttonText}>{text}</Text>
      )}
    </Pressable>
  );
}

// Kept while the app is closed so reopening shows the same view.
let lastCamera: Camera | null = null;
// The base map is drawn this far beyond each edge so a pan shows map, not blank.
const MARGIN = 160;

type Gesture = { k: number; dx: number; dy: number };
const NONE: Gesture = { k: 1, dx: 0, dy: 0 };

// The camera the screen shows while a gesture transforms the committed one.
function liveCamera(cam: Camera, size: Size, g: Gesture): Camera {
  if (g === NONE) return cam;
  const c = { x: size.width / 2, y: size.height / 2 };
  const center = toWorld(cam, size, { x: c.x - g.dx / g.k, y: c.y - g.dy / g.k });
  return { x: center.x, y: center.y, scale: cam.scale * g.k };
}

function MapScreen({ w, space }: { w: Workspace; space: string }) {
  const pack = useMemo(() => defaultPack(), []);
  const state = useWorkspace(w);
  const maps = useAnnotations(w, space);
  const live = useLiveLocation(w, state.address, state.devices, state.nearby, phoneLocator);
  const [size, setSize] = useState<Size | null>(null);
  const [cam, setCamRaw] = useState<Camera | null>(lastCamera);
  const [gesture, setGesture] = useState<Gesture>(NONE);
  const [sel, setSel] = useState<Selection>(null);
  const [tab, setTab] = useState<'places' | 'routes'>('places');
  const [query, setQuery] = useState('');
  const [plan, setPlan] = useState<Plan | null>(null);
  const [pickMine, setPickMine] = useState(false);
  const [moving, setMoving] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(true);
  const { flushPending } = maps;

  const setCam = useCallback(
    (next: Camera) => {
      if (!size) return;
      const c = clamp(next, pack, size);
      lastCamera = c;
      setCamRaw(c);
    },
    [pack, size],
  );

  const liveRef = useRef(live);
  liveRef.current = live;
  useEffect(() => {
    const sub = AppState.addEventListener('change', (v) => {
      if (v !== 'active' && !askingLocation) {
        void flushPending();
        // The listener closes in the background, so stop telling others where we are.
        if (liveRef.current.sharing) liveRef.current.stop();
      }
    });
    return () => sub.remove();
  }, [flushPending]);

  const selPlace = sel?.kind === 'place' ? maps.place(sel.doc) : null;
  const selRoute = sel?.kind === 'route' ? maps.route(sel.doc) : null;
  useEffect(() => {
    if (!maps.ready) return;
    if ((sel?.kind === 'place' && !selPlace) || (sel?.kind === 'route' && !selRoute)) setSel(null);
  }, [sel, selPlace, selRoute, maps.ready]);

  const hits = useMemo(() => search(pack, maps.places, query, 8), [pack, maps.places, query]);
  const result = useMemo(() => computePlan(pack, plan), [pack, plan]);

  const layout = (e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    const next = { width: Math.round(width), height: Math.round(height) };
    setSize(next);
    if (!cam) setCamRaw(lastCamera ?? fit(pack, next));
  };

  const focus = (at: Point, min = 1.4) => cam && setCam({ x: at.x, y: at.y, scale: Math.max(cam.scale, min) });

  const choose = (next: Selection) => {
    if (plan?.picking && next && next.kind !== 'route') {
      const end = endFor(pack, next, maps.place);
      if (end) {
        setPlan({ ...plan, [plan.picking]: end, picking: plan.picking === 'from' && !plan.to ? 'to' : null });
        return;
      }
    }
    setSel(next);
    setSheetOpen(true);
  };

  const savePlace = async (pos: LatLon, title?: string, poi?: string) => {
    const doc = await maps.act(null, (data, sp) => createPlace(data, sp, { pos, title, poi, by: state.address }), 'Could not save the pin.');
    if (doc) {
      setSel({ kind: 'place', doc });
      setTab('places');
    }
  };

  const onTap = (world: Point, screen: Point, labels: readonly Label[]) => {
    const pos = pack.unproject(world);
    if (pickMine) {
      live.setManual(pos);
      setPickMine(false);
      return;
    }
    if (moving) {
      const doc = moving;
      setMoving(null);
      void maps.act(doc, (data, sp) => movePlace(data, sp, doc, pos), 'Could not move the pin.');
      return;
    }
    const poi = poiAt(labels, screen, 22);
    if (poi) return choose({ kind: 'poi', id: poi });
    if (sel && !plan?.picking) return setSel(null);
    if (plan?.picking) return choose({ kind: 'point', pos });
  };
  // A long press drops a pin straight away, as people expect on a phone.
  const onLongPress = (world: Point) => {
    if (pickMine || moving) return onTap(world, { x: -1e4, y: -1e4 }, []);
    const pos = pack.unproject(world);
    if (plan?.picking) return choose({ kind: 'point', pos });
    void savePlace(pos);
  };

  const directions = (end: End | null) => end && setPlan({ from: null, to: end, picking: 'from' });

  const deletePlace = (pl: Place) => {
    maps.forget(pl.doc);
    setSel(null);
    void maps.act(null, (data, sp) => removeAnnotation(data, sp, pl.doc), 'Could not delete the pin.');
  };

  const saveRoute = async () => {
    if (!plan || !result || !('route' in result)) return;
    const line = result.route.points.map((pt) => pack.unproject(pt));
    const doc = await maps.act(
      null,
      (data, sp) =>
        createRoute(data, sp, {
          line,
          meters: result.route.meters,
          mode: 'walk',
          title: planTitle(plan),
          from: plan.from?.place ?? null,
          to: plan.to?.place ?? null,
          by: state.address,
        }),
      'Could not save the route.',
    );
    if (doc) {
      setPlan(null);
      setSel({ kind: 'route', doc });
      setTab('routes');
    }
  };

  const view = cam && size ? liveCamera(cam, size, gesture) : null;
  const toScr = (pt: Point) => (view && size ? toScreen(view, size, pt) : pt);
  const hint = pickMine
    ? 'Tap where you are'
    : moving
      ? 'Tap the new spot for the pin'
      : plan?.picking
        ? `Tap the map, a pin or a place for ${plan.picking === 'from' ? 'the start' : 'the destination'}`
        : null;

  return (
    <KeyboardAvoidingView style={s.page} behavior="padding">
      <View style={s.top}>
        <View style={s.searchBox}>
          <Search size={16} color={p.muted} />
          <TextInput
            style={s.searchInput}
            value={query}
            onChangeText={setQuery}
            placeholder="Search this map"
            placeholderTextColor={p.muted}
            returnKeyType="search"
            onSubmitEditing={() => hits[0] && pickHit(hits[0])}
            accessibilityLabel="Search places and streets"
          />
          {!!query && (
            <Pressable onPress={() => setQuery('')} hitSlop={8} accessibilityLabel="Clear search">
              <X size={16} color={p.muted} />
            </Pressable>
          )}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={live.sharing ? 'Stop sharing location' : 'Share live location'}
          onPress={() => {
            if (live.sharing) {
              live.stop();
              setPickMine(false);
            } else {
              live.start();
              setPickMine(false);
            }
          }}
          style={[s.liveBtn, live.sharing && s.liveOn]}
        >
          <Radio size={18} color={live.sharing ? 'white' : p.accent} />
        </Pressable>
      </View>
      <Text style={s.sync}>{syncLabel(state)}</Text>

      {query ? (
        <ScrollView style={s.results} keyboardShouldPersistTaps="handled">
          {hits.length ? (
            hits.map((h) => (
              <Pressable key={h.key} style={s.row} onPress={() => pickHit(h)}>
                <MapPin size={16} color={p.muted} />
                <View style={{ flex: 1 }}>
                  <Text style={s.rowTitle} numberOfLines={1}>
                    {h.name}
                  </Text>
                  <Text style={s.muted}>{h.detail}</Text>
                </View>
              </Pressable>
            ))
          ) : (
            <Text style={[s.muted, { padding: 16 }]}>Nothing on this map matches.</Text>
          )}
        </ScrollView>
      ) : null}

      <View style={s.mapBox} onLayout={layout}>
        {cam && size && view && (
          <MapView
            pack={pack}
            cam={cam}
            size={size}
            gesture={gesture}
            setGesture={setGesture}
            commit={(g) => {
              setGesture(NONE);
              setCam(liveCamera(cam, size, g));
            }}
            onTap={onTap}
            onLongPress={onLongPress}
            onDoubleTap={(at) => setCam(zoomAt(cam, size, at, 2))}
          >
            <Svg width={size.width} height={size.height} style={StyleSheet.absoluteFill} pointerEvents="none">
              {maps.routes.map((r) => (
                <RoutePath key={r.doc} points={r.line.map((pt) => toScr(pack.project(pt)))} color={routeColors[r.color]} selected={sel?.kind === 'route' && sel.doc === r.doc} />
              ))}
              {result && 'route' in result && <RoutePath points={result.route.points.map(toScr)} color="#2a64c6" selected dashed />}
            </Svg>
            {maps.places.map((pl) => {
              const at = toScr(pack.project(pl.pos));
              if (at.x < -40 || at.y < -40 || at.x > size.width + 40 || at.y > size.height + 40) return null;
              return (
                <PinMark
                  key={pl.doc}
                  at={at}
                  color={pinColors[pl.color].fill}
                  selected={sel?.kind === 'place' && sel.doc === pl.doc}
                  label={placeTitle(pl)}
                  starred={pl.starred}
                  onPress={() => choose({ kind: 'place', doc: pl.doc })}
                />
              );
            })}
            {sel?.kind === 'point' && <PinMark at={toScr(pack.project(sel.pos))} color="#5b6b68" selected label="Dropped pin" />}
            {sel?.kind === 'poi' &&
              (() => {
                const poi = poiById(pack, sel.id);
                return poi ? <PinMark at={toScr(poi)} color="#d0453b" selected label={poi.name} /> : null;
              })()}
            {plan?.from && <EndMark at={toScr(pack.project(plan.from.pos))} text="A" />}
            {plan?.to && <EndMark at={toScr(pack.project(plan.to.pos))} text="B" />}
            {live.peers.map((pe) => (
              <PeerMark key={pe.from} at={toScr(pack.project(pe))} label={short(pe.from)} fading={live.fading(pe)} />
            ))}
            {live.sharing && live.mine && <PeerMark at={toScr(pack.project(live.mine.pos))} label="You" mine fading={false} />}
          </MapView>
        )}
        {hint && (
          <View style={s.hint} pointerEvents="box-none">
            <Text style={s.hintText}>{hint}</Text>
            <Pressable
              onPress={() => {
                setPickMine(false);
                setMoving(null);
                if (plan?.picking) setPlan({ ...plan, picking: null });
              }}
              hitSlop={8}
            >
              <Text style={s.hintCancel}>Cancel</Text>
            </Pressable>
          </View>
        )}
        {view && (
          <View style={s.scale} pointerEvents="none">
            <View style={[s.scaleBar, { width: scaleBar(view, 70).px }]} />
            <Text style={s.scaleText}>{scaleBar(view, 70).label}</Text>
          </View>
        )}
        <Text style={s.attrib} numberOfLines={1}>
          Map data {pack.attribution} · {pack.license}
        </Text>
      </View>

      <View style={[s.sheet, !sheetOpen && { maxHeight: 44 }]}>
        <Pressable style={s.handleRow} onPress={() => setSheetOpen(!sheetOpen)} accessibilityLabel={sheetOpen ? 'Collapse panel' : 'Expand panel'}>
          <View style={s.handle} />
        </Pressable>
        <ScrollView contentContainerStyle={s.sheetBody} keyboardShouldPersistTaps="handled">
          {plan ? (
            <Planner plan={plan} setPlan={setPlan} result={result} save={() => void saveRoute()} sel={endFor(pack, sel, maps.place)} />
          ) : sel?.kind === 'place' && selPlace ? (
            <PlaceCard
              key={selPlace.doc}
              place={selPlace}
              maps={maps}
              pack={pack}
              address={state.address}
              close={() => setSel(null)}
              directions={() => directions(endFor(pack, sel, maps.place))}
              move={() => setMoving(selPlace.doc)}
              remove={() => deletePlace(selPlace)}
            />
          ) : sel?.kind === 'route' && selRoute ? (
            <RouteCard
              key={selRoute.doc}
              route={selRoute}
              maps={maps}
              address={state.address}
              close={() => setSel(null)}
              remove={() => {
                maps.forget(selRoute.doc);
                setSel(null);
                void maps.act(null, (data, sp) => removeAnnotation(data, sp, selRoute.doc));
              }}
            />
          ) : sel?.kind === 'poi' ? (
            (() => {
              const poi = poiById(pack, sel.id);
              if (!poi) return null;
              const pos = pack.unproject(poi);
              return (
                <View style={s.card}>
                  <CardHead title={poi.name} close={() => setSel(null)} />
                  <Text style={s.muted}>
                    {poiDetail(poi)} · {describePoint(pack, pos)}
                  </Text>
                  <View style={s.actions}>
                    <Btn text="Save place" press={() => void savePlace(pos, poi.name, poi.id)} />
                    <Btn text="Directions" quiet press={() => directions(endFor(pack, sel, maps.place))} />
                  </View>
                </View>
              );
            })()
          ) : sel?.kind === 'point' ? (
            <View style={s.card}>
              <CardHead title="Dropped pin" close={() => setSel(null)} />
              <Text style={s.muted}>{describePoint(pack, sel.pos)}</Text>
              <Text style={s.coords}>{formatLatLon(sel.pos)}</Text>
              <View style={s.actions}>
                <Btn text="Save pin" press={() => void savePlace(sel.pos)} />
                <Btn text="Directions" quiet press={() => directions(endFor(pack, sel, maps.place))} />
              </View>
            </View>
          ) : (
            <Lists
              tab={tab}
              setTab={setTab}
              maps={maps}
              pack={pack}
              pick={(sl) => {
                setSel(sl);
                if (sl?.kind === 'place') {
                  const pl = maps.place(sl.doc);
                  if (pl) focus(pack.project(pl.pos));
                }
                if (sl?.kind === 'route' && size) {
                  const r = maps.route(sl.doc);
                  const f = r && frame(r.line.map((pt) => pack.project(pt)), size, 40);
                  if (f) setCam(f);
                }
              }}
            />
          )}
          {(live.sharing || live.peers.length > 0) && (
            <LivePanel live={live} pack={pack} pickMine={pickMine} setPickMine={setPickMine} focus={(pt) => focus(pack.project(pt), 1)} />
          )}
          {maps.revived && (
            <Pressable style={s.banner} onPress={maps.dismissRevived}>
              <Text style={s.bannerText}>A pin or route you deleted came back because another device edited it. Tap to dismiss.</Text>
            </Pressable>
          )}
        </ScrollView>
      </View>
    </KeyboardAvoidingView>
  );

  function pickHit(h: Hit) {
    setQuery('');
    focus(h.at, h.type === 'street' ? 0.9 : 1.6);
    if (h.type === 'place') choose({ kind: 'place', doc: h.place.doc });
    else if (h.type === 'poi') choose({ kind: 'poi', id: h.poi });
    else choose({ kind: 'point', pos: pack.unproject(h.at) });
  }
}

// ---- Map view ----------------------------------------------------------------------------

type Touch = { x: number; y: number };
type Track =
  | { kind: 'pan'; start: Touch; moved: boolean; at: number }
  | { kind: 'pinch'; mid0: Touch; dist0: number; base: Gesture };

function MapView({
  pack,
  cam,
  size,
  gesture,
  setGesture,
  commit,
  onTap,
  onLongPress,
  onDoubleTap,
  children,
}: {
  pack: Pack;
  cam: Camera;
  size: Size;
  gesture: Gesture;
  setGesture: (g: Gesture) => void;
  commit: (g: Gesture) => void;
  onTap: (world: Point, screen: Point, labels: readonly Label[]) => void;
  onLongPress: (world: Point) => void;
  onDoubleTap: (at: Point) => void;
  children: ReactNode;
}) {
  const box = useRef<View>(null);
  const offset = useRef({ x: 0, y: 0 });
  const track = useRef<Track | null>(null);
  const current = useRef<Gesture>(NONE);
  const press = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastTap = useRef(0);
  const labels = useMemo(() => placeLabels(pack, cam, size, 45), [pack, cam, size]);
  const latest = useRef({ cam, size, labels, onTap, onLongPress, onDoubleTap, commit, setGesture });
  latest.current = { cam, size, labels, onTap, onLongPress, onDoubleTap, commit, setGesture };

  const responder = useMemo(() => {
    const points = (e: GestureResponderEvent): Touch[] => {
      const list = e.nativeEvent.touches.length ? e.nativeEvent.touches : [e.nativeEvent];
      return list.map((t) => ({ x: t.pageX - offset.current.x, y: t.pageY - offset.current.y }));
    };
    const two = (t: Touch[]) => ({
      mid: { x: (t[0].x + t[1].x) / 2, y: (t[0].y + t[1].y) / 2 },
      dist: Math.hypot(t[0].x - t[1].x, t[0].y - t[1].y),
    });
    const set = (g: Gesture) => {
      current.current = g;
      latest.current.setGesture(g);
    };
    const startPinch = (t: Touch[]) => {
      const { mid, dist } = two(t);
      // Content under mid now: undo the current transform.
      track.current = { kind: 'pinch', mid0: mid, dist0: dist || 1, base: current.current };
    };
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (e) => {
        box.current?.measureInWindow((x, y) => (offset.current = { x, y }));
        const t = points(e);
        if (t.length >= 2) return startPinch(t);
        track.current = { kind: 'pan', start: t[0], moved: false, at: Date.now() };
        clearTimeout(press.current);
        press.current = setTimeout(() => {
          const tr = track.current;
          if (tr?.kind === 'pan' && !tr.moved) {
            track.current = null;
            const { cam: c, size: sz } = latest.current;
            latest.current.onLongPress(toWorld(c, sz, tr.start));
          }
        }, 450);
      },
      onPanResponderMove: (e) => {
        const t = points(e);
        const tr = track.current;
        if (!tr) return;
        if (t.length >= 2) {
          clearTimeout(press.current);
          if (tr.kind !== 'pinch') return startPinch(t);
          const { mid, dist } = two(t);
          const c = { x: latest.current.size.width / 2, y: latest.current.size.height / 2 };
          const k = (tr.base.k * dist) / tr.dist0;
          // Keep the content that was under mid0 under mid.
          const ratio = dist / tr.dist0;
          const p0 = { x: tr.mid0.x, y: tr.mid0.y };
          const dx = mid.x - c.x - (p0.x - c.x - tr.base.dx) * ratio,
            dy = mid.y - c.y - (p0.y - c.y - tr.base.dy) * ratio;
          set({ k, dx, dy });
          return;
        }
        if (tr.kind !== 'pan') return;
        const dx = t[0].x - tr.start.x,
          dy = t[0].y - tr.start.y;
        if (!tr.moved && Math.hypot(dx, dy) > 6) {
          tr.moved = true;
          clearTimeout(press.current);
        }
        if (tr.moved) set({ k: 1, dx, dy });
      },
      onPanResponderRelease: (e) => {
        clearTimeout(press.current);
        const tr = track.current;
        track.current = null;
        const g = current.current;
        current.current = NONE;
        if (tr?.kind === 'pan' && !tr.moved) {
          const { cam: c, size: sz, labels: ls } = latest.current;
          const now = Date.now();
          if (now - lastTap.current < 280) {
            lastTap.current = 0;
            latest.current.onDoubleTap(tr.start);
          } else {
            lastTap.current = now;
            latest.current.onTap(toWorld(c, sz, tr.start), tr.start, ls);
          }
          void e;
          return;
        }
        if (g !== NONE) latest.current.commit(g);
      },
      onPanResponderTerminate: () => {
        clearTimeout(press.current);
        track.current = null;
        const g = current.current;
        current.current = NONE;
        if (g !== NONE) latest.current.commit(g);
      },
    });
  }, []);

  useEffect(() => () => clearTimeout(press.current), []);

  const transform = [{ translateX: gesture.dx }, { translateY: gesture.dy }, { scale: gesture.k }];
  return (
    <View
      ref={box}
      style={StyleSheet.absoluteFill}
      onLayout={() => box.current?.measureInWindow((x, y) => (offset.current = { x, y }))}
      accessibilityLabel={`Map of ${pack.name}. Drag to pan, pinch to zoom, touch and hold to drop a pin.`}
      {...responder.panHandlers}
    >
      <View style={[s.base, { width: size.width + MARGIN * 2, height: size.height + MARGIN * 2, transform }]} pointerEvents="none">
        <BaseMap pack={pack} cam={cam} size={size} labels={labels} />
      </View>
      <View style={StyleSheet.absoluteFill} pointerEvents="box-none">
        {children}
      </View>
    </View>
  );
}

// The base map for the committed camera, drawn MARGIN beyond each edge.
// Memoised so a gesture only moves it, without redrawing.
const BaseMap = memo(function BaseMap({ pack, cam, size, labels }: { pack: Pack; cam: Camera; size: Size; labels: Label[] }) {
  const sc = cam.scale;
  const tx = size.width / 2 - cam.x * sc + MARGIN,
    ty = size.height / 2 - cam.y * sc + MARGIN;
  const vb = viewBox(cam, size, MARGIN);
  const paths = useMemo(() => {
    const d = (shapes: Parameters<typeof pathData>[0], closed: boolean, min = 0) => pathData(shapes, vb, sc, tx, ty, closed, min);
    return {
      water: d(pack.water, true),
      land: d(pack.land, true),
      green: d(pack.green, true, 1.5),
      buildings: sc >= BUILDINGS_FROM ? d(pack.buildings, true, 2) : '',
      rail: d(pack.rail, false),
      roads: ROAD_CLASSES.filter((c) => showRoad(c, sc)).map((c) => ({
        cls: c,
        d: d(pack.roads.filter((r) => r.cls === c && !(r.flags & ROAD_TUNNEL)), false),
      })),
    };
  }, [pack, sc, tx, ty, vb.x0, vb.y0, vb.x1, vb.y1]); // eslint-disable-line react-hooks/exhaustive-deps
  const W = size.width + MARGIN * 2,
    H = size.height + MARGIN * 2;
  // Outside the region the pack covers.
  const r = { x0: tx, y0: ty, x1: pack.width * sc + tx, y1: pack.height * sc + ty };
  const outside = `M0 0H${W}V${H}H0Z M${r.x0} ${r.y0}V${r.y1}H${r.x1}V${r.y0}Z`;
  return (
    <Svg width={W} height={H}>
      <Path d={`M0 0H${W}V${H}H0Z`} fill={mapColors.land} />
      {!!paths.water && <Path d={paths.water} fill={mapColors.water} />}
      {!!paths.land && <Path d={paths.land} fill={mapColors.pier} />}
      {!!paths.green && <Path d={paths.green} fill={mapColors.green} />}
      {!!paths.buildings && <Path d={paths.buildings} fill={mapColors.building} />}
      {!!paths.rail && <Path d={paths.rail} stroke={mapColors.rail} strokeWidth={1.5} strokeDasharray="6 3" fill="none" />}
      {paths.roads.map(({ cls, d }) =>
        cls !== 'path' && d && roadWidth(cls, sc) >= 2.5 ? (
          <Path key={'c' + cls} d={d} stroke={mapColors.casing} strokeWidth={roadWidth(cls, sc) + 1.6} strokeLinecap="round" strokeLinejoin="round" fill="none" />
        ) : null,
      )}
      {paths.roads.map(({ cls, d }) =>
        d ? (
          <Path
            key={cls}
            d={d}
            stroke={roadStyle[cls].color}
            strokeWidth={roadWidth(cls, sc)}
            strokeDasharray={cls === 'path' ? '3 2.5' : undefined}
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
          />
        ) : null,
      )}
      <Path d={outside} fill="rgba(120,118,110,0.16)" fillRule="evenodd" />
      <G x={MARGIN} y={MARGIN}>
        {labels.map((l, i) =>
          l.kind === 'street' ? (
            <G key={i} transform={`translate(${l.x} ${l.y}) rotate(${l.angle})`}>
              <SvgText fontSize={11} fontWeight="500" textAnchor="middle" y={4} stroke={mapColors.halo} strokeWidth={3} strokeLinejoin="round" fill={mapColors.halo}>
                {l.text}
              </SvgText>
              <SvgText fontSize={11} fontWeight="500" textAnchor="middle" y={4} fill={l.color}>
                {l.text}
              </SvgText>
            </G>
          ) : (
            <G key={i} transform={`translate(${l.x} ${l.y})`}>
              <Circle r={3.5} fill={l.color} stroke="white" strokeWidth={1.2} />
              <SvgText fontSize={11} fontWeight="600" x={7} y={4} stroke={mapColors.halo} strokeWidth={3} strokeLinejoin="round" fill={mapColors.halo}>
                {l.text}
              </SvgText>
              <SvgText fontSize={11} fontWeight="600" x={7} y={4} fill={l.color}>
                {l.text}
              </SvgText>
            </G>
          ),
        )}
      </G>
    </Svg>
  );
});

function RoutePath({ points, color, selected, dashed }: { points: Point[]; color: string; selected?: boolean; dashed?: boolean }) {
  if (points.length < 2) return null;
  const d = 'M' + points.map((pt) => `${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`).join('L');
  return (
    <G>
      <Path d={d} stroke="white" strokeWidth={selected ? 9 : 7} fill="none" strokeLinecap="round" strokeLinejoin="round" />
      <Path
        d={d}
        stroke={color}
        strokeWidth={selected ? 6 : 4.5}
        opacity={selected ? 1 : 0.75}
        strokeDasharray={dashed ? '8 5' : undefined}
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </G>
  );
}

function PinMark({
  at,
  color,
  selected,
  label,
  starred,
  onPress,
}: {
  at: Point;
  color: string;
  selected?: boolean;
  label: string;
  starred?: boolean;
  onPress?: () => void;
}) {
  const sz = selected ? 34 : 28;
  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      hitSlop={8}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={[s.pin, { left: at.x - sz / 2, top: at.y - sz, zIndex: selected ? 2 : 1 }]}
    >
      <MapPin size={sz} color="white" fill={color} strokeWidth={1.6} />
      {starred && (
        <View style={[s.pinStar, { left: sz / 2 - 6, top: sz * 0.22 }]}>
          <Star size={12} color={color} fill={color} />
        </View>
      )}
      {selected && (
        <Text style={s.pinLabel} numberOfLines={1}>
          {label}
        </Text>
      )}
    </Pressable>
  );
}

const EndMark = ({ at, text }: { at: Point; text: string }) => (
  <View style={[s.end, { left: at.x - 12, top: at.y - 12 }]} pointerEvents="none">
    <Text style={s.endText}>{text}</Text>
  </View>
);

const PeerMark = ({ at, label, fading, mine }: { at: Point; label: string; fading: boolean; mine?: boolean }) => (
  <View style={[s.peer, { left: at.x - 9, top: at.y - 9, opacity: fading ? 0.45 : 1 }]} pointerEvents="none">
    <View style={[s.peerDot, mine && { backgroundColor: p.accent }]} />
    <Text style={s.peerLabel} numberOfLines={1}>
      {label}
    </Text>
  </View>
);

// ---- Sheet -----------------------------------------------------------------------------------

const CardHead = ({ title, close, children }: { title?: string; close: () => void; children?: ReactNode }) => (
  <View style={s.cardHead}>
    {children ?? (
      <Text style={s.head} numberOfLines={2}>
        {title}
      </Text>
    )}
    <Pressable onPress={close} hitSlop={10} accessibilityLabel="Close">
      <X size={20} color={p.muted} />
    </Pressable>
  </View>
);

function Lists({
  tab,
  setTab,
  maps,
  pack,
  pick,
}: {
  tab: 'places' | 'routes';
  setTab: (t: 'places' | 'routes') => void;
  maps: Annotations;
  pack: Pack;
  pick: (sl: Selection) => void;
}) {
  const t = (id: 'places' | 'routes', text: string) => (
    <Pressable key={id} onPress={() => setTab(id)} style={[s.tab, tab === id && s.tabOn]} accessibilityRole="tab" accessibilityState={{ selected: tab === id }}>
      <Text style={[s.tabText, tab === id && { color: 'white' }]}>{text}</Text>
    </Pressable>
  );
  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: 'row', gap: 8 }}>
        {t('places', `Saved places${maps.places.length ? ` (${maps.places.length})` : ''}`)}
        {t('routes', `Routes${maps.routes.length ? ` (${maps.routes.length})` : ''}`)}
      </View>
      {!maps.ready ? (
        <Text style={s.muted}>Loading…</Text>
      ) : tab === 'places' ? (
        maps.places.length ? (
          maps.places.map((pl) => (
            <Pressable key={pl.doc} style={s.row} onPress={() => pick({ kind: 'place', doc: pl.doc })}>
              <View style={[s.dot, { backgroundColor: pinColors[pl.color].fill }]} />
              <View style={{ flex: 1 }}>
                <Text style={s.rowTitle} numberOfLines={1}>
                  {placeTitle(pl)}
                  {pl.starred ? ' ★' : ''}
                </Text>
                <Text style={s.muted} numberOfLines={1}>
                  {pl.note.split('\n')[0] || describePoint(pack, pl.pos)}
                </Text>
              </View>
            </Pressable>
          ))
        ) : (
          <EmptyState id="maps" compact>Touch and hold the map to drop a pin. Pins sync to your linked devices.</EmptyState>
        )
      ) : maps.routes.length ? (
        maps.routes.map((r) => (
          <Pressable key={r.doc} style={s.row} onPress={() => pick({ kind: 'route', doc: r.doc })}>
            <View style={[s.dot, { backgroundColor: routeColors[r.color] }]} />
            <View style={{ flex: 1 }}>
              <Text style={s.rowTitle} numberOfLines={1}>
                {routeTitle(r)}
              </Text>
              <Text style={s.muted}>
                {formatDistance(r.meters)} · {formatWalk(r.meters)} walk
              </Text>
            </View>
          </Pressable>
        ))
      ) : (
        <Text style={s.muted}>Select a place and choose Directions to find a walking route on this {deviceNoun}.</Text>
      )}
    </View>
  );
}

function PlaceCard({
  place,
  maps,
  pack,
  address,
  close,
  directions,
  move,
  remove,
}: {
  place: Place;
  maps: Annotations;
  pack: Pack;
  address: string;
  close: () => void;
  directions: () => void;
  move: () => void;
  remove: () => void;
}) {
  const { act, flushSoon } = maps;
  const writeTitle = useCallback(
    async (before: string, after: string) => {
      const merged = await act(null, async (data, sp) => editText(data, sp, place.doc, 'title', before, after));
      flushSoon(place.doc);
      return merged;
    },
    [act, flushSoon, place.doc],
  );
  const writeNote = useCallback(
    async (before: string, after: string) => {
      const merged = await act(null, async (data, sp) => editText(data, sp, place.doc, 'note', before, after));
      flushSoon(place.doc);
      return merged;
    },
    [act, flushSoon, place.doc],
  );
  const [title, setTitle] = useSharedText(place.title, writeTitle);
  const [note, setNote] = useSharedText(place.note, writeNote);
  return (
    <View style={s.card}>
      <CardHead close={close}>
        <TextInput style={[s.head, { flex: 1 }]} value={title} placeholder="Dropped pin" placeholderTextColor={p.muted} onChangeText={setTitle} accessibilityLabel="Name" />
        <Pressable
          hitSlop={8}
          accessibilityLabel={place.starred ? 'Unstar' : 'Star'}
          onPress={() => void act(place.doc, (d, sp) => setStarred(d, sp, place.doc, !place.starred))}
        >
          <Star size={20} color={place.starred ? '#c98306' : p.muted} fill={place.starred ? '#c98306' : 'none'} />
        </Pressable>
      </CardHead>
      <Text style={s.muted}>{describePoint(pack, place.pos)}</Text>
      <Text style={s.coords}>{formatLatLon(place.pos)}</Text>
      <TextInput style={s.input} value={note} placeholder="Add a note" placeholderTextColor={p.muted} onChangeText={setNote} multiline accessibilityLabel="Note" />
      <View style={s.swatches}>
        {(Object.keys(pinColors) as PinColor[]).map((c) => (
          <Pressable
            key={c}
            accessibilityRole="radio"
            accessibilityLabel={pinColors[c].name}
            accessibilityState={{ checked: place.color === c }}
            onPress={() => void act(place.doc, (d, sp) => setPlaceColor(d, sp, place.doc, c))}
            style={[s.swatch, { backgroundColor: pinColors[c].fill }, place.color === c && s.swatchOn]}
          />
        ))}
      </View>
      <View style={s.actions}>
        <Btn press={directions} text="Directions">
          <Navigation size={16} color="white" />
        </Btn>
        <Btn quiet press={move} text="Move" />
        <Btn danger press={remove} text="Delete">
          <Trash2 size={16} color="#b23a32" />
        </Btn>
      </View>
      {!!place.by && <Text style={s.small}>{byLabel(place.by, address)}</Text>}
    </View>
  );
}

function RouteCard({
  route,
  maps,
  address,
  close,
  remove,
}: {
  route: RouteLine;
  maps: Annotations;
  address: string;
  close: () => void;
  remove: () => void;
}) {
  const { act, flushSoon } = maps;
  const write = useCallback(
    async (before: string, after: string) => {
      const merged = await act(null, async (data, sp) => editText(data, sp, route.doc, 'title', before, after));
      flushSoon(route.doc);
      return merged;
    },
    [act, flushSoon, route.doc],
  );
  const [title, setTitle] = useSharedText(route.title, write);
  return (
    <View style={s.card}>
      <CardHead close={close}>
        <TextInput style={[s.head, { flex: 1 }]} value={title} placeholder="Route" placeholderTextColor={p.muted} onChangeText={setTitle} accessibilityLabel="Route name" />
      </CardHead>
      <View style={s.big}>
        <Footprints size={18} color={p.ink} />
        <Text style={s.bigText}>
          {formatWalk(route.meters)} · {formatDistance(route.meters)}
        </Text>
      </View>
      <View style={s.actions}>
        <Btn danger press={remove} text="Delete route">
          <Trash2 size={16} color="#b23a32" />
        </Btn>
      </View>
      <Text style={s.small}>
        {byLabel(route.by, address)}
        {route.by ? ' · ' : ''}Walking route computed from the map data on the device that saved it.
      </Text>
    </View>
  );
}

function Planner({
  plan,
  setPlan,
  result,
  save,
  sel,
}: {
  plan: Plan;
  setPlan: (pl: Plan | null) => void;
  result: ReturnType<typeof computePlan>;
  save: () => void;
  sel: End | null;
}) {
  const end = (which: 'from' | 'to') => {
    const e = plan[which];
    const picking = plan.picking === which;
    return (
      <Pressable style={[s.endRow, picking && s.endRowOn]} onPress={() => setPlan({ ...plan, picking: picking ? null : which })}>
        <View style={s.endBadge}>
          <Text style={s.endText}>{which === 'from' ? 'A' : 'B'}</Text>
        </View>
        <Text style={{ flex: 1, color: e ? p.ink : p.muted }} numberOfLines={1}>
          {e ? e.label : picking ? 'Tap the map, a pin or a place' : which === 'from' ? 'Choose a start' : 'Choose a destination'}
        </Text>
        <Text style={s.quietText}>{picking ? 'Cancel' : e ? 'Change' : 'Choose'}</Text>
      </Pressable>
    );
  };
  return (
    <View style={s.card}>
      <CardHead title="Walking directions" close={() => setPlan(null)} />
      {end('from')}
      {end('to')}
      <View style={s.actions}>
        <Btn quiet press={() => setPlan({ from: plan.to, to: plan.from, picking: null })} text="Swap">
          <ArrowLeftRight size={15} color={p.accent} />
        </Btn>
        {sel && !plan.picking && <Btn quiet press={() => setPlan({ ...plan, from: sel })} text="Start from selection" />}
      </View>
      {result && 'route' in result && (
        <>
          <View style={s.big}>
            <Footprints size={18} color={p.ink} />
            <Text style={s.bigText}>
              {formatWalk(result.route.meters)} · {formatDistance(result.route.meters)}
            </Text>
          </View>
          <Text style={s.small}>Calculated on this {deviceNoun} from the bundled street data. No traffic, closures or elevation.</Text>
          <Btn text="Save route" press={save} />
        </>
      )}
      {result && 'error' in result && <Text style={s.warn}>{result.error}</Text>}
    </View>
  );
}

function LivePanel({
  live,
  pack,
  pickMine,
  setPickMine,
  focus,
}: {
  live: Live;
  pack: Pack;
  pickMine: boolean;
  setPickMine: (v: boolean) => void;
  focus: (pt: LatLon) => void;
}) {
  const away = (pt: LatLon) => (pack.contains(pt) ? '' : ' · outside this map');
  return (
    <View style={[s.card, { gap: 6 }]}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <Radio size={16} color={p.ink} />
        <Text style={s.rowTitle}>Live location</Text>
      </View>
      {live.sharing && (
        <>
          <Text style={s.muted}>
            {live.reachable
              ? `Sending to ${live.reachable} linked device${live.reachable > 1 ? 's' : ''} in reach. Never saved.`
              : 'No linked device in reach, so nothing is being sent.'}
          </Text>
          {live.problem && <Text style={s.warn}>{live.problem}</Text>}
          <Text style={s.small}>
            {live.mine
              ? live.mine.source === 'gps'
                ? `Your position from this ${deviceNoun}${live.mine.acc ? `, ±${Math.round(live.mine.acc)} m` : ''}${away(live.mine.pos)}`
                : `A spot you chose${away(live.mine.pos)}`
              : live.problem
                ? 'Tap the map where you are.'
                : 'Waiting for a position…'}
          </Text>
          <Btn quiet text={pickMine ? 'Cancel' : 'Set my position on the map'} press={() => setPickMine(!pickMine)} />
        </>
      )}
      {live.peers.map((pe) => (
        <Pressable key={pe.from} style={s.row} onPress={() => focus(pe)}>
          <View style={[s.dot, { backgroundColor: '#2a64c6', opacity: live.fading(pe) ? 0.4 : 1 }]} />
          <View style={{ flex: 1 }}>
            <Text style={s.rowTitle}>{short(pe.from)}</Text>
            <Text style={s.muted} numberOfLines={1}>
              {formatAge(Date.now() - pe.received)}
              {pe.source === 'manual' ? ' · chosen spot' : pe.acc ? ` · ±${Math.round(pe.acc)} m` : ''}
              {live.mine ? ` · ${formatDistance(distance(live.mine.pos, pe))} away` : ''}
              {away(pe)}
            </Text>
          </View>
        </Pressable>
      ))}
    </View>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: p.paper },
  top: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingTop: 4 },
  searchBox: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    borderColor: p.rule,
    borderRadius: 12,
    backgroundColor: 'white',
    paddingHorizontal: 10,
  },
  searchInput: { flex: 1, fontSize: 16, paddingVertical: 9, color: p.ink },
  liveBtn: { width: 42, height: 42, borderRadius: 12, borderWidth: 1, borderColor: p.rule, backgroundColor: 'white', alignItems: 'center', justifyContent: 'center' },
  liveOn: { backgroundColor: p.accent, borderColor: p.accent },
  sync: { color: p.muted, fontSize: 12, paddingHorizontal: 14, paddingVertical: 4 },
  results: { maxHeight: 260, marginHorizontal: 12, backgroundColor: 'white', borderRadius: 12, borderWidth: 1, borderColor: p.rule },
  mapBox: { flex: 1, overflow: 'hidden', backgroundColor: mapColors.land, borderTopWidth: 1, borderColor: p.rule },
  base: { position: 'absolute', left: -MARGIN, top: -MARGIN },
  attrib: {
    position: 'absolute',
    right: 0,
    bottom: 0,
    fontSize: 10,
    color: '#3b4744',
    backgroundColor: '#ffffffcc',
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderTopLeftRadius: 6,
    maxWidth: '75%',
  },
  scale: { position: 'absolute', left: 10, bottom: 18, flexDirection: 'row', alignItems: 'center', gap: 5 },
  scaleBar: { height: 6, borderWidth: 1.5, borderTopWidth: 0, borderColor: '#3b4744' },
  scaleText: { fontSize: 10, color: '#3b4744' },
  hint: {
    position: 'absolute',
    top: 10,
    left: 12,
    right: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: '#162e2eee',
    borderRadius: 12,
    paddingVertical: 9,
    paddingHorizontal: 14,
  },
  hintText: { flex: 1, color: 'white', fontSize: 14 },
  hintCancel: { color: '#9fe0d6', fontWeight: '600' },
  sheet: {
    maxHeight: '45%',
    backgroundColor: 'white',
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    marginTop: -14,
    shadowColor: '#000',
    shadowOpacity: 0.12,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: -2 },
  },
  handleRow: { alignItems: 'center', paddingVertical: 8 },
  handle: { width: 38, height: 5, borderRadius: 3, backgroundColor: '#0000002a' },
  sheetBody: { paddingHorizontal: 16, paddingBottom: 24, gap: 12 },
  card: { gap: 8 },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  head: { fontWeight: '600', fontSize: 19, color: p.ink, paddingVertical: 2 },
  muted: { color: p.muted, fontSize: 14 },
  small: { color: p.muted, fontSize: 12.5 },
  warn: { color: '#9a4a00', fontSize: 14 },
  coords: { color: '#3b4744', fontSize: 13, fontVariant: ['tabular-nums'] },
  panel: { backgroundColor: 'white', padding: 14, borderRadius: 16, gap: 8, borderColor: p.rule, borderWidth: 1 },
  input: {
    color: p.ink,
    fontSize: 16,
    padding: 10,
    minHeight: 64,
    borderWidth: 1,
    borderRadius: 12,
    borderColor: p.rule,
    backgroundColor: 'white',
    textAlignVertical: 'top',
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 9 },
  rowTitle: { fontWeight: '600', fontSize: 15, color: p.ink },
  dot: { width: 12, height: 12, borderRadius: 6 },
  tab: { paddingVertical: 6, paddingHorizontal: 13, borderRadius: 99, borderWidth: 1, borderColor: p.rule, backgroundColor: 'white' },
  tabOn: { backgroundColor: p.accent, borderColor: p.accent },
  tabText: { color: p.ink, fontWeight: '500', fontSize: 13 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
  button: {
    justifyContent: 'center',
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: p.accent,
    paddingVertical: 10,
    paddingHorizontal: 15,
    borderRadius: 12,
  },
  buttonText: { color: 'white', fontWeight: '600', fontSize: 15 },
  quiet: {
    justifyContent: 'center',
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 10,
    paddingHorizontal: 10,
    borderRadius: 12,
  },
  quietText: { color: p.accent, fontWeight: '600', fontSize: 15 },
  dangerText: { color: '#b23a32', fontWeight: '600', fontSize: 15 },
  swatches: { flexDirection: 'row', gap: 10 },
  swatch: { width: 30, height: 30, borderRadius: 15, borderWidth: 2, borderColor: 'white' },
  swatchOn: { borderColor: p.ink },
  big: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  bigText: { fontSize: 18, fontWeight: '600', color: p.ink },
  banner: { backgroundColor: '#fff4d6', padding: 10, borderRadius: 10 },
  bannerText: { color: '#5c4300', fontSize: 13 },
  pin: { position: 'absolute', alignItems: 'center' },
  pinStar: { position: 'absolute', backgroundColor: 'white', borderRadius: 6 },
  pinLabel: {
    position: 'absolute',
    top: -20,
    backgroundColor: '#ffffffee',
    borderRadius: 6,
    paddingHorizontal: 6,
    fontSize: 12,
    fontWeight: '600',
    color: p.ink,
    maxWidth: 180,
    overflow: 'hidden',
  },
  end: {
    position: 'absolute',
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: '#2a64c6',
    borderWidth: 2,
    borderColor: 'white',
    alignItems: 'center',
    justifyContent: 'center',
  },
  endText: { color: 'white', fontWeight: '700', fontSize: 12 },
  endRow: { flexDirection: 'row', alignItems: 'center', gap: 10, borderWidth: 1, borderColor: p.rule, borderRadius: 12, padding: 8 },
  endRowOn: { borderColor: '#2a64c6' },
  endBadge: { width: 22, height: 22, borderRadius: 11, backgroundColor: '#2a64c6', alignItems: 'center', justifyContent: 'center' },
  peer: { position: 'absolute', flexDirection: 'row', alignItems: 'center', gap: 4 },
  peerDot: { width: 18, height: 18, borderRadius: 9, backgroundColor: '#2a64c6', borderWidth: 3, borderColor: 'white' },
  peerLabel: { fontSize: 11, fontWeight: '600', color: p.ink, backgroundColor: '#ffffffe6', borderRadius: 5, paddingHorizontal: 4 },
});
