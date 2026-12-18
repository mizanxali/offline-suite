import { useEffect, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { FileText, Image as ImageIcon, Search, X } from 'lucide-react-native';
import { palette as p, short, useWorkspace } from '@suite/ui';
import type { Workspace } from '@suite/workspace';
import { answerPick, servePicks, type AssetPick } from '@suite/workspace/pick';
import { describeWhereabouts, matchesQuery, usePickable, type Pickable } from '../shared/pickable';
import { deviceNoun } from '@suite/ui/native';

// The shell's Drive and Photos picker on iPhone. It answers `asset.pick`
// requests from the open app in a sheet over it. The app stays mounted
// underneath, so drafts and scroll positions survive.

const size = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < 1024 * 1024
      ? `${Math.round(n / 1024)} KB`
      : `${(n / 1024 / 1024).toFixed(1)} MB`;
const DOT = {
  local: '#148059',
  nearby: '#d39b21',
  away: '#c2ccc7',
  nowhere: '#c2ccc7',
  checking: '#c2ccc7',
};

export function AssetPicker({ w }: { w: Workspace }) {
  const [request, setRequest] = useState<AssetPick | null>(null);
  useEffect(() => servePicks(w, setRequest), [w]);
  const cancel = () => request && answerPick(w, request.requestId, null);
  return (
    <Modal
      visible={!!request}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={cancel}
    >
      {request && <Picker key={request.requestId} w={w} request={request} cancel={cancel} />}
    </Modal>
  );
}

function Picker({ w, request, cancel }: { w: Workspace; request: AssetPick; cancel: () => void }) {
  const state = useWorkspace(w);
  const { space, lists, where, choose } = usePickable(w, request);
  const [tab, setTab] = useState<'drive' | 'photos'>(
    request.accept?.length && request.accept.every((a) => a.startsWith('image/'))
      ? 'photos'
      : 'drive',
  );
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const name = (a: string) => (a === state.address ? `this ${deviceNoun}` : short(a));
  const items: Pickable[] = lists
    ? (tab === 'drive' ? lists.drive : lists.photos).filter((i) => matchesQuery(i, query))
    : [];
  const pick = async (item: Pickable) => {
    setBusy(true);
    try {
      answerPick(w, request.requestId, await choose(item));
    } finally {
      setBusy(false);
    }
  };
  const kinds = request.accept?.length ? request.accept.join(', ') : 'any file';
  return (
    <View style={s.page}>
      <View style={s.head}>
        <Text style={s.title} accessibilityRole="header" numberOfLines={1}>
          {request.title || 'Choose a file'}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Cancel"
          hitSlop={8}
          onPress={cancel}
          style={s.icon}
        >
          <X size={22} color={p.ink} />
        </Pressable>
      </View>
      <View style={s.tabs}>
        {(['drive', 'photos'] as const).map((t) => (
          <Pressable
            key={t}
            accessibilityRole="tab"
            accessibilityState={{ selected: tab === t }}
            onPress={() => setTab(t)}
            style={[s.tab, tab === t && s.tabOn]}
          >
            <Text style={[s.tabText, tab === t && { color: 'white' }]}>
              {t === 'drive' ? 'Drive' : 'Photos'}
              {lists ? ` ${(t === 'drive' ? lists.drive : lists.photos).length}` : ''}
            </Text>
          </Pressable>
        ))}
      </View>
      <View style={s.search}>
        <Search size={17} color={p.muted} />
        <TextInput
          style={s.searchInput}
          placeholder="Search by name"
          placeholderTextColor={p.muted}
          value={query}
          onChangeText={setQuery}
          autoCorrect={false}
          clearButtonMode="while-editing"
          accessibilityLabel="Search files"
        />
      </View>
      <ScrollView contentContainerStyle={{ paddingBottom: 40 }} keyboardShouldPersistTaps="handled">
        {!space ? (
          <Text style={s.muted}>Link this {deviceNoun} to your workspace first.</Text>
        ) : !lists ? (
          <Text style={s.muted}>Looking for files…</Text>
        ) : !items.length ? (
          <Text style={s.muted}>
            {query
              ? 'No matching files.'
              : tab === 'drive'
                ? `No Drive files of the kind this app takes (${kinds}).`
                : `No photos of the kind this app takes (${kinds}).`}
          </Text>
        ) : (
          items.map((item) => {
            const at = where(item);
            const Icon = item.asset.mime.startsWith('image/') ? ImageIcon : FileText;
            const line = [
              item.app === 'drive' ? item.folder || 'Drive' : item.albums.join(', ') || 'Photos',
              size(item.asset.size),
              describeWhereabouts(at, name),
            ].join(' · ');
            return (
              <Pressable
                key={item.app + item.id}
                accessibilityRole="button"
                accessibilityLabel={`${item.asset.name}, ${line}`}
                disabled={busy}
                onPress={() => void pick(item)}
                style={({ pressed }) => [s.row, { opacity: pressed || busy ? 0.6 : 1 }]}
              >
                <Icon size={22} color={p.muted} />
                <View style={{ flex: 1 }}>
                  <Text style={s.name} numberOfLines={1}>
                    {item.asset.name}
                  </Text>
                  <Text style={s.muted} numberOfLines={2}>
                    {line}
                  </Text>
                </View>
                <View style={[s.dot, { backgroundColor: DOT[at.state] }]} />
              </Pressable>
            );
          })
        )}
        <Text style={[s.muted, { marginTop: 12 }]}>
          The app keeps a reference. Files not on this {deviceNoun} are fetched from a linked device that
          has them.
        </Text>
      </ScrollView>
    </View>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: p.paper, padding: 18, gap: 12 },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { fontSize: 22, fontWeight: '700', color: p.ink, flexShrink: 1 },
  icon: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  tabs: { flexDirection: 'row', gap: 8 },
  tab: {
    paddingVertical: 9,
    paddingHorizontal: 16,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: p.rule,
    backgroundColor: 'white',
    minHeight: 40,
    justifyContent: 'center',
  },
  tabOn: { backgroundColor: p.accent, borderColor: p.accent },
  tabText: { fontWeight: '600', color: p.ink, fontSize: 15 },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    borderColor: p.rule,
    borderRadius: 12,
    backgroundColor: 'white',
    paddingHorizontal: 12,
  },
  searchInput: { flex: 1, fontSize: 16, paddingVertical: 10, color: p.ink },
  muted: { color: p.muted, fontSize: 14 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 10,
    minHeight: 56,
    borderBottomWidth: 1,
    borderColor: p.rule,
  },
  name: { fontSize: 16, fontWeight: '600', color: p.ink },
  dot: { width: 10, height: 10, borderRadius: 5 },
});
