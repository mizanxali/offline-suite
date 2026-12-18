import { AppTitle } from '@suite/ui/web';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  ArrowLeftRight,
  Footprints,
  LocateFixed,
  MapPin,
  Minus,
  Navigation,
  Plus,
  Radio,
  Route as RouteIcon,
  Search,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import type { AppProps, Workspace } from '@suite/workspace';
import { short, useWorkspace } from '@suite/ui';
import { defaultPack, poiById } from '../shared/region';
import type { LatLon, Pack, Point } from '../shared/pack';
import { clamp, fit, panBy, scaleBar, toScreen, toWorld, zoomAt, frame, type Camera, type Size } from '../shared/camera';
import { formatAge, formatDistance, formatLatLon, formatWalk, distance } from '../shared/geo';
import { poiAt, type Label } from '../shared/style';
import { search, type Hit } from '../shared/search';
import {
  createPlace,
  createRoute,
  editText,
  movePlace,
  removeAnnotation,
  setPlaceColor,
  setRouteColor,
  setStarred,
} from '../shared/places';
import {
  pinColors,
  placeTitle,
  routeColors,
  routeTitle,
  type PinColor,
  type Place,
  type RouteColor,
  type RouteLine,
} from '../shared/schema';
import {
  byLabel,
  computePlan,
  describePoint,
  endFor,
  planTitle,
  poiDetail,
  type End,
  type Plan,
  type Selection,
} from '../shared/plan';
import {
  syncLabel,
  useAnnotations,
  useLiveLocation,
  useSharedText,
  type Annotations,
  type Live,
  type Locator,
} from '../shared/useMaps';
import { draw, type Overlay } from './draw';
import './maps.css';

export default function MapsApp({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <div className="maps">
        <AppTitle id="maps" />
        <div className="maps-empty">
          <p>Saved places and routes live in your personal workspace so your linked devices can share them.</p>
          <p>
            To use the workspace of another device, open Devices and join it first. Two separately created
            workspaces cannot be merged later.
          </p>
          <div className="maps-row">
            <button
              className="primary"
              onClick={() => workspace.create().catch(() => workspace.report('Could not create a workspace.'))}
            >
              Create workspace on this device
            </button>
            <button onClick={onClose}>Back</button>
          </div>
        </div>
      </div>
    );
  return <MapScreen key={state.space} w={workspace} space={state.space} />;
}

const browserLocator: Locator | null =
  typeof navigator !== 'undefined' && 'geolocation' in navigator
    ? {
        watch(onPos, onError) {
          const id = navigator.geolocation.watchPosition(
            (p) => onPos({ lat: p.coords.latitude, lon: p.coords.longitude }, p.coords.accuracy ?? null),
            (e) =>
              onError(
                e.code === 1
                  ? 'Location access is off for this app. Click the map to share a spot instead.'
                  : 'No position from this device. Click the map to share a spot instead.',
              ),
            { enableHighAccuracy: true, maximumAge: 10_000, timeout: 20_000 },
          );
          return () => navigator.geolocation.clearWatch(id);
        },
      }
    : null;

// Kept while the app is closed so reopening shows the same view.
let lastCamera: Camera | null = null;

type Toast = { text: string; undo?: () => void } | null;

function MapScreen({ w, space }: { w: Workspace; space: string }) {
  const pack = useMemo(() => defaultPack(), []);
  const state = useWorkspace(w);
  const maps = useAnnotations(w, space);
  const live = useLiveLocation(w, state.address, state.devices, state.nearby, browserLocator);
  const [size, setSize] = useState<Size>({ width: 800, height: 600 });
  const [cam, setCamRaw] = useState<Camera>(() => lastCamera ?? fit(pack, { width: 800, height: 600 }));
  const setCam = useCallback(
    (next: Camera | ((c: Camera) => Camera)) =>
      setCamRaw((cur) => {
        const c = clamp(typeof next === 'function' ? next(cur) : next, pack, size);
        lastCamera = c;
        return c;
      }),
    [pack, size],
  );
  const [sel, setSel] = useState<Selection>(null);
  const [tab, setTab] = useState<'places' | 'routes'>('places');
  const [query, setQuery] = useState('');
  const [plan, setPlan] = useState<Plan | null>(null);
  const [pickMine, setPickMine] = useState(false);
  const [toast, setToast] = useState<Toast>(null);
  const { flushPending } = maps;

  useEffect(() => {
    const hide = () => document.visibilityState === 'hidden' && void flushPending();
    const leave = () => void flushPending();
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', leave);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', leave);
    };
  }, [flushPending]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(t);
  }, [toast]);

  // A selection removed on another device closes.
  const selPlace = sel?.kind === 'place' ? maps.place(sel.doc) : null;
  const selRoute = sel?.kind === 'route' ? maps.route(sel.doc) : null;
  useEffect(() => {
    if (!maps.ready) return;
    if ((sel?.kind === 'place' && !selPlace) || (sel?.kind === 'route' && !selRoute)) setSel(null);
  }, [sel, selPlace, selRoute, maps.ready]);

  const hits = useMemo(() => search(pack, maps.places, query), [pack, maps.places, query]);
  const result = useMemo(() => computePlan(pack, plan), [pack, plan]);

  const focus = useCallback(
    (at: Point, minScale = 1.4) => setCam((c) => ({ x: at.x, y: at.y, scale: Math.max(c.scale, minScale) })),
    [setCam],
  );

  const choose = (next: Selection) => {
    // While picking a route end, a chosen place fills it.
    if (plan?.picking && next && next.kind !== 'route') {
      const end = endFor(pack, next, maps.place);
      if (end) {
        setPlan({ ...plan, [plan.picking]: end, picking: plan.picking === 'from' && !plan.to ? 'to' : null });
        return;
      }
    }
    setSel(next);
  };

  const onTap = (world: Point, screen: Point, labels: readonly Label[]) => {
    const pos = pack.unproject(world);
    if (pickMine) {
      live.setManual(pos);
      setPickMine(false);
      return;
    }
    const poi = poiAt(labels, screen);
    if (poi) return choose({ kind: 'poi', id: poi });
    if (sel && !plan?.picking) return setSel(null);
    choose({ kind: 'point', pos });
  };

  const directions = (end: End | null) => {
    if (!end) return;
    setPlan({ from: null, to: end, picking: 'from' });
  };

  const savePlace = async (pos: LatLon, title?: string, poi?: string) => {
    const doc = await maps.act(null, (data, sp) => createPlace(data, sp, { pos, title, poi, by: state.address }), 'Could not save the pin.');
    if (doc) {
      setSel({ kind: 'place', doc });
      setTab('places');
    }
  };

  const deletePlace = async (p: Place) => {
    maps.forget(p.doc);
    setSel(null);
    await maps.act(null, (data, sp) => removeAnnotation(data, sp, p.doc), 'Could not delete the pin.');
    setToast({
      text: `Deleted “${placeTitle(p)}”`,
      undo: () =>
        void maps.act(null, (data, sp) =>
          createPlace(data, sp, { pos: p.pos, title: p.title, note: p.note, color: p.color, starred: p.starred, poi: p.poi, by: p.by }),
        ),
    });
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

  const overlayRoutes = useMemo(() => {
    const list: Overlay['routes'] = maps.routes.map((r) => ({
      points: r.line.map((p) => pack.project(p)),
      color: routeColors[r.color],
      selected: sel?.kind === 'route' && sel.doc === r.doc,
    }));
    if (result && 'route' in result) list.push({ points: result.route.points, color: '#2a64c6', selected: true, draft: true });
    return list;
  }, [maps.routes, pack, sel, result]);

  const showAll = () => {
    const pts = [...maps.places.map((p) => pack.project(p.pos)), ...live.peers.map((p) => pack.project(p))];
    const f = frame(pts.filter((p) => p.x >= 0 && p.y >= 0 && p.x <= pack.width && p.y <= pack.height), size);
    setCam(f ?? fit(pack, size));
  };

  const sync = syncLabel(state);
  return (
    <div className="maps">
      <div className="maps-head">
        <AppTitle id="maps" />
        <label className="maps-search app-search">
          <Search size={16} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={`Search ${pack.name}`}
            aria-label="Search places and streets"
            onKeyDown={(e) => {
              if (e.key === 'Escape') setQuery('');
              if (e.key === 'Enter' && hits[0]) pickHit(hits[0]);
            }}
          />
          {query && (
            <button className="plain" aria-label="Clear search" onClick={() => setQuery('')}>
              <X size={15} />
            </button>
          )}
        </label>
        <small className="maps-sync">{sync}</small>
        <button
          className={live.sharing ? 'live on' : 'live'}
          aria-pressed={live.sharing}
          onClick={() => {
            if (live.sharing) {
              live.stop();
              setPickMine(false);
            } else {
              live.start();
              if (!browserLocator) setPickMine(true);
            }
          }}
        >
          <Radio size={16} />
          {live.sharing ? 'Stop sharing location' : 'Share live location'}
        </button>
      </div>

      <div className="maps-body">
        <aside className="maps-side">
          {query ? (
            <Results hits={hits} pick={pickHit} />
          ) : plan ? (
            <Planner plan={plan} setPlan={setPlan} result={result} save={saveRoute} sel={endFor(pack, sel, maps.place)} />
          ) : sel?.kind === 'place' && selPlace ? (
            <PlaceCard
              key={selPlace.doc}
              place={selPlace}
              maps={maps}
              pack={pack}
              address={state.address}
              close={() => setSel(null)}
              directions={() => directions(endFor(pack, sel, maps.place))}
              remove={() => void deletePlace(selPlace)}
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
            <PoiCard
              pack={pack}
              id={sel.id}
              close={() => setSel(null)}
              save={(pos, title, poi) => void savePlace(pos, title, poi)}
              directions={() => directions(endFor(pack, sel, maps.place))}
            />
          ) : sel?.kind === 'point' ? (
            <div className="maps-card">
              <CardHead title="Dropped pin" close={() => setSel(null)} />
              <p className="maps-muted">{describePoint(pack, sel.pos)}</p>
              <p className="maps-coords">{formatLatLon(sel.pos)}</p>
              <div className="maps-row">
                <button className="primary" onClick={() => void savePlace(sel.pos)}>
                  <MapPin size={16} /> Save pin
                </button>
                <button onClick={() => directions(endFor(pack, sel, maps.place))}>
                  <Navigation size={16} /> Directions
                </button>
              </div>
            </div>
          ) : (
            <Lists
              tab={tab}
              setTab={setTab}
              maps={maps}
              pack={pack}
              pick={(s) => {
                setSel(s);
                if (s?.kind === 'place') focus(pack.project(maps.place(s.doc)!.pos));
                if (s?.kind === 'route') {
                  const r = maps.route(s.doc);
                  const f = r && frame(r.line.map((p) => pack.project(p)), size);
                  if (f) setCam(f);
                }
              }}
            />
          )}
          {live.sharing || live.peers.length ? (
            <LivePanel
              live={live}
              pack={pack}
              located={!!browserLocator}
              pickMine={pickMine}
              setPickMine={setPickMine}
              focus={(p) => focus(pack.project(p), 1)}
            />
          ) : null}
          {maps.revived && (
            <p className="maps-note">
              A pin or route you deleted came back because another device edited it.{' '}
              <button className="plain" onClick={maps.dismissRevived}>
                OK
              </button>
            </p>
          )}
        </aside>

        <MapView
          pack={pack}
          cam={cam}
          setCam={setCam}
          size={size}
          setSize={setSize}
          routes={overlayRoutes}
          onTap={onTap}
          crosshair={pickMine || !!plan?.picking}
        >
          {(toScr) => (
            <>
              {maps.routes.map((r) => {
                const mid = r.line[Math.floor(r.line.length / 2)];
                const at = toScr(pack.project(mid));
                return (
                  <button
                    key={r.doc}
                    className="maps-route-tag"
                    style={{ left: at.x, top: at.y, borderColor: routeColors[r.color] }}
                    onClick={() => setSel({ kind: 'route', doc: r.doc })}
                  >
                    {formatWalk(r.meters)}
                  </button>
                );
              })}
              {maps.places.map((p) => (
                <Pin
                  key={p.doc}
                  at={toScr(pack.project(p.pos))}
                  color={pinColors[p.color].fill}
                  title={placeTitle(p)}
                  selected={sel?.kind === 'place' && sel.doc === p.doc}
                  starred={p.starred}
                  onClick={() => choose({ kind: 'place', doc: p.doc })}
                  onMove={(screen) => {
                    const pos = pack.unproject(toWorldFromScreen(screen));
                    void maps.act(p.doc, (data, sp) => movePlace(data, sp, p.doc, pos), 'Could not move the pin.');
                  }}
                />
              ))}
              {sel?.kind === 'point' && <Pin at={toScr(pack.project(sel.pos))} color="#5b6b68" title="Dropped pin" selected ghost />}
              {sel?.kind === 'poi' && (() => {
                const poi = poiById(pack, sel.id);
                return poi ? <Pin at={toScr(poi)} color="#d0453b" title={poi.name} selected ghost /> : null;
              })()}
              {plan?.from && <EndDot at={toScr(pack.project(plan.from.pos))} text="A" />}
              {plan?.to && <EndDot at={toScr(pack.project(plan.to.pos))} text="B" />}
              {live.peers.map((p) => (
                <PeerDot
                  key={p.from}
                  at={toScr(pack.project(p))}
                  label={short(p.from)}
                  fading={live.fading(p)}
                  radius={p.acc ? p.acc * cam.scale : 0}
                />
              ))}
              {live.sharing && live.mine && <PeerDot at={toScr(pack.project(live.mine.pos))} label="You" mine fading={false} radius={live.mine.acc ? live.mine.acc * cam.scale : 0} />}
            </>
          )}
        </MapView>
      </div>
      {toast && (
        <div className="maps-toast" role="status">
          {toast.text}
          {toast.undo && (
            <button
              className="plain"
              onClick={() => {
                toast.undo?.();
                setToast(null);
              }}
            >
              Undo
            </button>
          )}
        </div>
      )}
      <div className="maps-foot">
        <button className="plain" onClick={showAll}>
          <LocateFixed size={15} /> Show all pins
        </button>
      </div>
    </div>
  );

  function toWorldFromScreen(screen: Point) {
    return toWorld(cam, size, screen);
  }

  function pickHit(h: Hit) {
    setQuery('');
    focus(h.at, h.type === 'street' ? 0.9 : 1.6);
    if (h.type === 'place') choose({ kind: 'place', doc: h.place.doc });
    else if (h.type === 'poi') choose({ kind: 'poi', id: h.poi });
    else choose({ kind: 'point', pos: pack.unproject(h.at) });
  }
}

// ---- Map view -----------------------------------------------------------------------

type DragState = { id: number; start: Point; last: Point; moved: boolean };

function MapView({
  pack,
  cam,
  setCam,
  size,
  setSize,
  routes,
  onTap,
  crosshair,
  children,
}: {
  pack: Pack;
  cam: Camera;
  setCam: (c: Camera | ((c: Camera) => Camera)) => void;
  size: Size;
  setSize: (s: Size) => void;
  routes: Overlay['routes'];
  onTap: (world: Point, screen: Point, labels: readonly Label[]) => void;
  crosshair: boolean;
  children: (toScreen: (p: Point) => Point) => ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const labels = useRef<Label[]>([]);
  const drag = useRef<DragState | null>(null);
  const pointers = useRef(new Map<number, Point>());
  const pinch = useRef<{ dist: number; mid: Point } | null>(null);
  const fitted = useRef(lastCamera !== null);

  useLayoutEffect(() => {
    const el = box.current!;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      const next = { width: Math.max(1, Math.round(r.width)), height: Math.max(1, Math.round(r.height)) };
      setSize(next);
      if (!fitted.current) {
        fitted.current = true;
        setCam(fit(pack, next));
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [pack, setSize, setCam]);

  // Redraw on the next frame after any change.
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const id = requestAnimationFrame(() => {
      const dpr = window.devicePixelRatio || 1;
      const wpx = Math.round(size.width * dpr),
        hpx = Math.round(size.height * dpr);
      if (c.width !== wpx || c.height !== hpx) {
        c.width = wpx;
        c.height = hpx;
      }
      const ctx = c.getContext('2d');
      if (ctx) labels.current = draw(ctx, pack, cam, size, dpr, { routes });
    });
    return () => cancelAnimationFrame(id);
  }, [pack, cam, size, routes]);

  // Non-passive wheel so the page does not scroll while zooming.
  useEffect(() => {
    const el = box.current!;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const at = { x: e.clientX - r.left, y: e.clientY - r.top };
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      setCam((c) => zoomAt(c, size, at, Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0025))));
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [setCam, size]);

  const local = (e: { clientX: number; clientY: number }) => {
    const r = box.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const down = (e: ReactPointerEvent) => {
    if (e.button !== 0 || e.target !== canvas.current) return;
    const p = local(e);
    pointers.current.set(e.pointerId, p);
    (e.target as Element).setPointerCapture(e.pointerId);
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = { dist: Math.hypot(a.x - b.x, a.y - b.y), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
      drag.current = null;
    } else drag.current = { id: e.pointerId, start: p, last: p, moved: false };
  };
  const move = (e: ReactPointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return;
    const p = local(e);
    pointers.current.set(e.pointerId, p);
    if (pinch.current && pointers.current.size >= 2) {
      const [a, b] = [...pointers.current.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y),
        mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const prev = pinch.current;
      setCam((c) => zoomAt(panBy(c, mid.x - prev.mid.x, mid.y - prev.mid.y), size, mid, dist / (prev.dist || 1)));
      pinch.current = { dist, mid };
      return;
    }
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    if (!d.moved && Math.hypot(p.x - d.start.x, p.y - d.start.y) > 4) d.moved = true;
    if (d.moved) setCam((c) => panBy(c, p.x - d.last.x, p.y - d.last.y));
    d.last = p;
  };
  const up = (e: ReactPointerEvent) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
    const d = drag.current;
    if (d && d.id === e.pointerId) {
      drag.current = null;
      if (!d.moved && e.type === 'pointerup') onTap(toWorld(cam, size, d.start), d.start, labels.current);
    }
  };

  const bar = scaleBar(cam);
  const toScr = (p: Point) => toScreen(cam, size, p);
  return (
    <div
      className={crosshair ? 'maps-map picking' : 'maps-map'}
      ref={box}
      tabIndex={0}
      aria-label={`Map of ${pack.name}. Drag to pan, scroll to zoom, click to drop a pin.`}
      onKeyDown={(e) => {
        const step = 80;
        const k: Record<string, () => void> = {
          ArrowLeft: () => setCam((c) => panBy(c, step, 0)),
          ArrowRight: () => setCam((c) => panBy(c, -step, 0)),
          ArrowUp: () => setCam((c) => panBy(c, 0, step)),
          ArrowDown: () => setCam((c) => panBy(c, 0, -step)),
          '+': () => setCam((c) => ({ ...c, scale: c.scale * 1.5 })),
          '=': () => setCam((c) => ({ ...c, scale: c.scale * 1.5 })),
          '-': () => setCam((c) => ({ ...c, scale: c.scale / 1.5 })),
        };
        if (e.target === e.currentTarget && k[e.key]) {
          e.preventDefault();
          k[e.key]();
        }
      }}
    >
      <canvas
        ref={canvas}
        style={{ width: size.width, height: size.height }}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onDoubleClick={(e) => {
          const at = local(e);
          setCam((c) => zoomAt(c, size, at, 2));
        }}
      />
      <div className="maps-layer">{children(toScr)}</div>
      <div className="maps-zoom">
        <button aria-label="Zoom in" onClick={() => setCam((c) => ({ ...c, scale: c.scale * 1.6 }))}>
          <Plus size={16} />
        </button>
        <button aria-label="Zoom out" onClick={() => setCam((c) => ({ ...c, scale: c.scale / 1.6 }))}>
          <Minus size={16} />
        </button>
      </div>
      <div className="maps-scale" aria-hidden>
        <span style={{ width: bar.px }} />
        {bar.label}
      </div>
      <div className="maps-attrib">
        {pack.name} · Map data {pack.attribution} · {pack.license} · bundled {pack.built}, no network
      </div>
    </div>
  );
}

function Pin({
  at,
  color,
  title,
  selected,
  starred,
  ghost,
  onClick,
  onMove,
}: {
  at: Point;
  color: string;
  title: string;
  selected?: boolean;
  starred?: boolean;
  ghost?: boolean;
  onClick?: () => void;
  onMove?: (screen: Point) => void;
}) {
  const [dragAt, setDragAt] = useState<Point | null>(null);
  const start = useRef<{ x: number; y: number; ox: number; oy: number; moved: boolean } | null>(null);
  const dragged = useRef(false);
  const pos = dragAt ?? at;
  return (
    <button
      className={['maps-pin', selected && 'selected', ghost && 'ghost', dragAt && 'dragging'].filter(Boolean).join(' ')}
      style={{ left: pos.x, top: pos.y }}
      title={selected && onMove ? `${title} · drag to move` : title}
      aria-label={title}
      onPointerDown={(e) => {
        if (!onMove || !selected) return;
        e.stopPropagation();
        (e.target as Element).setPointerCapture(e.pointerId);
        start.current = { x: e.clientX, y: e.clientY, ox: at.x, oy: at.y, moved: false };
      }}
      onPointerMove={(e) => {
        const s = start.current;
        if (!s) return;
        const dx = e.clientX - s.x,
          dy = e.clientY - s.y;
        if (!s.moved && Math.hypot(dx, dy) < 4) return;
        s.moved = true;
        setDragAt({ x: s.ox + dx, y: s.oy + dy });
      }}
      onPointerUp={() => {
        const s = start.current;
        start.current = null;
        dragged.current = !!s?.moved;
        if (s?.moved && dragAt) onMove?.(dragAt);
        setDragAt(null);
      }}
      onClick={(e) => {
        e.stopPropagation();
        if (dragged.current) dragged.current = false;
        else onClick?.();
      }}
    >
      <svg width="28" height="36" viewBox="0 0 28 36" aria-hidden>
        <path d="M14 35C14 35 2 21.5 2 13.5a12 12 0 0 1 24 0C26 21.5 14 35 14 35Z" fill={color} stroke="#fff" strokeWidth="2" />
        {starred ? (
          <path d="m14 7 1.9 3.9 4.3.6-3.1 3 .7 4.3L14 16.8l-3.8 2 .7-4.3-3.1-3 4.3-.6Z" fill="#fff" />
        ) : (
          <circle cx="14" cy="13.5" r="4.2" fill="#fff" />
        )}
      </svg>
      {selected && !ghost && <span>{title}</span>}
    </button>
  );
}

const EndDot = ({ at, text }: { at: Point; text: string }) => (
  <span className="maps-end" style={{ left: at.x, top: at.y }}>
    {text}
  </span>
);

const PeerDot = ({ at, label, fading, mine, radius }: { at: Point; label: string; fading: boolean; mine?: boolean; radius: number }) => (
  <span className={['maps-peer', fading && 'fading', mine && 'mine'].filter(Boolean).join(' ')} style={{ left: at.x, top: at.y }}>
    {radius > 12 && <i style={{ width: radius * 2, height: radius * 2 }} />}
    <b />
    <em>{label}</em>
  </span>
);

// ---- Side panel -------------------------------------------------------------------------

const CardHead = ({ title, close }: { title: string; close: () => void }) => (
  <div className="maps-card-head">
    <h2>{title}</h2>
    <button className="plain" aria-label="Close" onClick={close}>
      <X size={16} />
    </button>
  </div>
);

function Results({ hits, pick }: { hits: Hit[]; pick: (h: Hit) => void }) {
  if (!hits.length) return <p className="maps-muted">Nothing on this map matches.</p>;
  return (
    <ul className="maps-list">
      {hits.map((h) => (
        <li key={h.key}>
          <button onClick={() => pick(h)}>
            {h.type === 'street' ? <RouteIcon size={16} /> : <MapPin size={16} />}
            <span>
              <strong>{h.name}</strong>
              <small>{h.detail}</small>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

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
  pick: (s: Selection) => void;
}) {
  return (
    <div>
      <div className="maps-tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'places'} className={tab === 'places' ? 'active' : ''} onClick={() => setTab('places')}>
          Saved places {maps.places.length ? `(${maps.places.length})` : ''}
        </button>
        <button role="tab" aria-selected={tab === 'routes'} className={tab === 'routes' ? 'active' : ''} onClick={() => setTab('routes')}>
          Routes {maps.routes.length ? `(${maps.routes.length})` : ''}
        </button>
      </div>
      {!maps.ready ? (
        <p className="maps-muted">Loading…</p>
      ) : tab === 'places' ? (
        maps.places.length ? (
          <ul className="maps-list">
            {maps.places.map((p) => (
              <li key={p.doc}>
                <button onClick={() => pick({ kind: 'place', doc: p.doc })}>
                  <i className="maps-dot" style={{ background: pinColors[p.color].fill }} />
                  <span>
                    <strong>
                      {placeTitle(p)} {p.starred && <Star size={12} fill="currentColor" />}
                    </strong>
                    <small>{p.note.split('\n')[0] || describePoint(pack, p.pos)}</small>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="maps-muted">Click anywhere on the map to drop a pin. Pins sync to your linked devices.</p>
        )
      ) : maps.routes.length ? (
        <ul className="maps-list">
          {maps.routes.map((r) => (
            <li key={r.doc}>
              <button onClick={() => pick({ kind: 'route', doc: r.doc })}>
                <i className="maps-dot" style={{ background: routeColors[r.color] }} />
                <span>
                  <strong>{routeTitle(r)}</strong>
                  <small>
                    {formatDistance(r.meters)} · {formatWalk(r.meters)} walk
                  </small>
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="maps-muted">Select a place and choose Directions to find a walking route on this device.</p>
      )}
    </div>
  );
}

function PlaceCard({
  place,
  maps,
  pack,
  address,
  close,
  directions,
  remove,
}: {
  place: Place;
  maps: Annotations;
  pack: Pack;
  address: string;
  close: () => void;
  directions: () => void;
  remove: () => void;
}) {
  const { act, flushSoon } = maps;
  const writer = (field: 'title' | 'note') => async (before: string, after: string) => {
    const merged = await act(null, async (data, sp) => editText(data, sp, place.doc, field, before, after));
    flushSoon(place.doc);
    return merged;
  };
  const writeTitle = useMemo(() => writer('title'), [place.doc, act, flushSoon]); // eslint-disable-line react-hooks/exhaustive-deps
  const writeNote = useMemo(() => writer('note'), [place.doc, act, flushSoon]); // eslint-disable-line react-hooks/exhaustive-deps
  const [title, setTitle] = useSharedText(place.title, writeTitle);
  const [note, setNote] = useSharedText(place.note, writeNote);
  return (
    <div className="maps-card">
      <div className="maps-card-head">
        <input className="maps-title" value={title} placeholder="Dropped pin" aria-label="Name" onChange={(e) => setTitle(e.target.value)} />
        <button
          className="plain"
          aria-label={place.starred ? 'Unstar' : 'Star'}
          aria-pressed={place.starred}
          onClick={() => void act(place.doc, (d, sp) => setStarred(d, sp, place.doc, !place.starred))}
        >
          <Star size={17} fill={place.starred ? '#c98306' : 'none'} color={place.starred ? '#c98306' : 'currentColor'} />
        </button>
        <button className="plain" aria-label="Close" onClick={close}>
          <X size={16} />
        </button>
      </div>
      <p className="maps-muted">{describePoint(pack, place.pos)}</p>
      <p className="maps-coords">{formatLatLon(place.pos)}</p>
      <textarea value={note} placeholder="Add a note" aria-label="Note" rows={3} onChange={(e) => setNote(e.target.value)} />
      <div className="maps-swatches" role="radiogroup" aria-label="Pin colour">
        {(Object.keys(pinColors) as PinColor[]).map((c) => (
          <button
            key={c}
            role="radio"
            aria-checked={place.color === c}
            aria-label={pinColors[c].name}
            className={place.color === c ? 'on' : ''}
            style={{ background: pinColors[c].fill }}
            onClick={() => void act(place.doc, (d, sp) => setPlaceColor(d, sp, place.doc, c))}
          />
        ))}
      </div>
      <div className="maps-row">
        <button className="primary" onClick={directions}>
          <Navigation size={16} /> Directions
        </button>
        <button className="danger" onClick={remove}>
          <Trash2 size={16} /> Delete
        </button>
      </div>
      <p className="maps-muted small">
        {byLabel(place.by, address)}
        {place.by ? ' · ' : ''}Select the pin on the map and drag it to move it.
      </p>
    </div>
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
    <div className="maps-card">
      <div className="maps-card-head">
        <input className="maps-title" value={title} placeholder="Route" aria-label="Route name" onChange={(e) => setTitle(e.target.value)} />
        <button className="plain" aria-label="Close" onClick={close}>
          <X size={16} />
        </button>
      </div>
      <p className="maps-big">
        <Footprints size={18} /> {formatWalk(route.meters)} · {formatDistance(route.meters)}
      </p>
      <div className="maps-swatches" role="radiogroup" aria-label="Route colour">
        {(Object.keys(routeColors) as RouteColor[]).map((c) => (
          <button
            key={c}
            role="radio"
            aria-checked={route.color === c}
            aria-label={c}
            className={route.color === c ? 'on' : ''}
            style={{ background: routeColors[c] }}
            onClick={() => void act(route.doc, (d, sp) => setRouteColor(d, sp, route.doc, c))}
          />
        ))}
      </div>
      <div className="maps-row">
        <button className="danger" onClick={remove}>
          <Trash2 size={16} /> Delete route
        </button>
      </div>
      <p className="maps-muted small">
        {byLabel(route.by, address)}
        {route.by ? ' · ' : ''}Walking route computed from the map data on the device that saved it.
      </p>
    </div>
  );
}

function PoiCard({
  pack,
  id,
  close,
  save,
  directions,
}: {
  pack: Pack;
  id: string;
  close: () => void;
  save: (pos: LatLon, title: string, poi: string) => void;
  directions: () => void;
}) {
  const poi = poiById(pack, id);
  if (!poi) return null;
  const pos = pack.unproject(poi);
  return (
    <div className="maps-card">
      <CardHead title={poi.name} close={close} />
      <p className="maps-muted">
        {poiDetail(poi)} · {describePoint(pack, pos)}
      </p>
      <p className="maps-coords">{formatLatLon(pos)}</p>
      <div className="maps-row">
        <button className="primary" onClick={() => save(pos, poi.name, poi.id)}>
          <Star size={16} /> Save place
        </button>
        <button onClick={directions}>
          <Navigation size={16} /> Directions
        </button>
      </div>
    </div>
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
  setPlan: (p: Plan | null) => void;
  result: ReturnType<typeof computePlan>;
  save: () => void;
  sel: End | null;
}) {
  const end = (which: 'from' | 'to') => {
    const e = plan[which];
    const picking = plan.picking === which;
    return (
      <div className={picking ? 'maps-end-row picking' : 'maps-end-row'}>
        <b>{which === 'from' ? 'A' : 'B'}</b>
        <span>{e ? e.label : picking ? 'Click the map, a pin or a place' : which === 'from' ? 'Choose a start' : 'Choose a destination'}</span>
        <button className="plain" onClick={() => setPlan({ ...plan, picking: picking ? null : which })}>
          {picking ? 'Cancel' : e ? 'Change' : 'Choose'}
        </button>
      </div>
    );
  };
  return (
    <div className="maps-card">
      <CardHead title="Walking directions" close={() => setPlan(null)} />
      {end('from')}
      {end('to')}
      <div className="maps-row">
        <button className="plain" onClick={() => setPlan({ from: plan.to, to: plan.from, picking: null })}>
          <ArrowLeftRight size={15} /> Swap
        </button>
        {sel && !plan.picking && (
          <button className="plain" onClick={() => setPlan({ ...plan, from: sel })}>
            Start from selection
          </button>
        )}
      </div>
      {result && 'route' in result && (
        <>
          <p className="maps-big">
            <Footprints size={18} /> {formatWalk(result.route.meters)} · {formatDistance(result.route.meters)}
          </p>
          <p className="maps-muted small">Calculated on this device from the bundled street data. No traffic, closures or elevation.</p>
          <button className="primary" onClick={save}>
            Save route
          </button>
        </>
      )}
      {result && 'error' in result && <p className="maps-warn">{result.error}</p>}
    </div>
  );
}

function LivePanel({
  live,
  pack,
  located,
  pickMine,
  setPickMine,
  focus,
}: {
  live: Live;
  pack: Pack;
  located: boolean;
  pickMine: boolean;
  setPickMine: (v: boolean) => void;
  focus: (p: LatLon) => void;
}) {
  const away = (p: LatLon) => (pack.contains(p) ? '' : ' · outside this map');
  return (
    <div className="maps-live">
      <h3>
        <Radio size={15} /> Live location
      </h3>
      {live.sharing && (
        <>
          <p>
            {live.reachable
              ? `Sending to ${live.reachable} linked device${live.reachable > 1 ? 's' : ''} in reach. Never saved.`
              : 'No linked device in reach, so nothing is being sent.'}
          </p>
          {live.problem && <p className="maps-warn">{live.problem}</p>}
          {live.mine ? (
            <p className="maps-muted small">
              {live.mine.source === 'gps'
                ? `Your position from this device${live.mine.acc ? `, ±${Math.round(live.mine.acc)} m` : ''}${away(live.mine.pos)}`
                : `A spot you chose${away(live.mine.pos)}`}
            </p>
          ) : (
            <p className="maps-muted small">{located && !live.problem ? 'Waiting for a position…' : 'Click the map where you are.'}</p>
          )}
          <button className="plain" aria-pressed={pickMine} onClick={() => setPickMine(!pickMine)}>
            {pickMine ? 'Cancel' : 'Set my position on the map'}
          </button>
        </>
      )}
      {live.peers.map((p) => (
        <button key={p.from} className="maps-peer-row" onClick={() => focus(p)}>
          <i className={live.fading(p) ? 'fading' : ''} />
          <span>
            <strong>{short(p.from)}</strong>
            <small>
              {formatAge(Date.now() - p.received)}
              {p.source === 'manual' ? ' · chosen spot' : p.acc ? ` · ±${Math.round(p.acc)} m` : ''}
              {live.mine ? ` · ${formatDistance(distance(live.mine.pos, p))} away` : ''}
              {away(p)}
            </small>
          </span>
        </button>
      ))}
    </div>
  );
}
