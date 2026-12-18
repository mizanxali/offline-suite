import { useState } from 'react';
import { Image, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Search, Star, X } from 'lucide-react-native';
import type { Workspace } from '@suite/workspace';
import { palette as p, useWorkspace } from '@suite/ui';
import { selectionFor, type ContactChoice, type ContactSelected } from '../shared/export';
import { useAvatar } from '../shared/useContacts';
import { useContactChoices } from '../shared/usePicker';
import { initials, shortAddress, tint } from '../shared/schema';
import { deviceNoun } from '@suite/ui/native';

// The contact picker for Chat, Mail, Meet and Calendar on iPhone.
//
//   import ContactPicker from '../../contacts/ios/ContactPicker';
//   <ContactPicker workspace={workspace} onPick={(e) => …} onCancel={…} />
//
// Same behavior as `web/ContactPicker.tsx`: `onPick` receives the
// `contacts.selected` event (stable contact ID, display name, chosen peer
// address, and the card's first `email` when it has one). Store the ID and address, never the name. Cards without a device
// address are shown disabled; cards with several ask which one.

export type ContactPickerProps = {
  workspace: Workspace;
  title?: string;
  requireAddress?: boolean;
  publish?: boolean;
  onPick: (event: ContactSelected, choice: ContactChoice) => void;
  onCancel: () => void;
};

export default function ContactPicker({
  workspace,
  title = 'Choose a contact',
  requireAddress = false,
  publish = true,
  onPick,
  onCancel,
}: ContactPickerProps) {
  const { space } = useWorkspace(workspace);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const { choices, ready } = useContactChoices(workspace, space, { query, requireAddress });
  const pick = (choice: ContactChoice, addressId?: string) => {
    const selected = selectionFor(choice, addressId);
    if (!selected) return;
    // The contract's optional `email`: the card's first address, for Mail and Calendar.
    const event: ContactSelected = choice.emails[0] ? { ...selected, email: choice.emails[0] } : selected;
    if (publish) workspace.publish(event);
    onPick(event, choice);
  };
  return (
    <View style={s.page}>
      <View style={s.head}>
        <Text style={s.title} accessibilityRole="header">
          {title}
        </Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Close" hitSlop={8} onPress={onCancel} style={s.icon}>
          <X size={22} color={p.ink} />
        </Pressable>
      </View>
      <View style={s.search}>
        <Search size={17} color={p.muted} />
        <TextInput
          style={s.searchInput}
          placeholder="Search name, email or number"
          placeholderTextColor={p.muted}
          value={query}
          onChangeText={setQuery}
          autoCorrect={false}
          clearButtonMode="while-editing"
          accessibilityLabel="Search contacts"
        />
      </View>
      <ScrollView contentContainerStyle={{ paddingBottom: 40 }} keyboardShouldPersistTaps="handled">
        {!space ? (
          <Text style={s.muted}>Link this {deviceNoun} to your workspace to use contacts.</Text>
        ) : !ready ? (
          <Text style={s.muted}>Opening contacts…</Text>
        ) : !choices.length ? (
          <Text style={s.muted}>{query ? 'No matching contacts.' : 'No contacts with a device address yet.'}</Text>
        ) : (
          choices.map((c) => (
            <View key={c.id}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${c.displayName}, ${c.detail}`}
                accessibilityState={{ disabled: !c.addresses.length, expanded: c.addresses.length > 1 ? open === c.id : undefined }}
                disabled={!c.addresses.length}
                onPress={() => (c.addresses.length > 1 ? setOpen(open === c.id ? null : c.id) : pick(c))}
                style={({ pressed }) => [s.row, { opacity: !c.addresses.length ? 0.45 : pressed ? 0.6 : 1 }]}
              >
                <ChoiceFace w={workspace} choice={c} />
                <View style={{ flex: 1 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    <Text style={s.name} numberOfLines={1}>
                      {c.displayName}
                    </Text>
                    {c.starred && <Star size={13} color="#b58100" fill="#e8b730" />}
                  </View>
                  <Text style={s.muted} numberOfLines={1}>
                    {[c.detail, !c.addresses.length && 'No device address', c.addresses.length > 1 && `${c.addresses.length} devices`]
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                </View>
              </Pressable>
              {open === c.id &&
                c.addresses.map((a) => (
                  <Pressable
                    key={a.id}
                    accessibilityRole="button"
                    accessibilityLabel={`${a.label || 'Device'} ${a.address}`}
                    onPress={() => pick(c, a.id)}
                    style={({ pressed }) => [s.address, { opacity: pressed ? 0.6 : 1 }]}
                  >
                    <Text style={s.addressText}>
                      {a.label || 'Device'} · {shortAddress(a.address)}
                    </Text>
                  </Pressable>
                ))}
            </View>
          ))
        )}
      </ScrollView>
    </View>
  );
}

function ChoiceFace({ w, choice }: { w: Workspace; choice: ContactChoice }) {
  const avatar = useAvatar(w, choice.avatar);
  if (avatar.status === 'local') return <Image source={{ uri: avatar.uri }} style={s.face} />;
  return (
    <View style={[s.face, { backgroundColor: tint(choice.id) }]}>
      <Text style={s.faceText}>{initials(choice.displayName)}</Text>
    </View>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: p.paper, padding: 18, gap: 12 },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { fontSize: 22, fontWeight: '700', color: p.ink },
  icon: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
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
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 8, minHeight: 56 },
  name: { fontSize: 17, fontWeight: '600', color: p.ink, flexShrink: 1 },
  face: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  faceText: { fontWeight: '700', color: '#2c3a38' },
  address: {
    marginLeft: 52,
    marginBottom: 6,
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderRadius: 12,
    backgroundColor: '#efecfb',
    minHeight: 44,
    justifyContent: 'center',
  },
  addressText: { color: '#2c2466', fontWeight: '600' },
});
