import { StyleSheet, Text, View } from 'react-native';
import { apps, type AppId } from '@suite/contracts';
import { palette } from './index';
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
} from 'lucide-react-native';

export const icons = {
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

export function EmptyState({
  id,
  children,
  compact = false,
}: {
  id: AppId;
  children: string;
  compact?: boolean;
}) {
  const Icon = icons[id];
  const color = apps.find(([slug]) => slug === id)![3];
  return (
    <View style={compact ? styles.inline : styles.empty}>
      <View
        accessible={false}
        style={[compact ? styles.small : styles.mark, { backgroundColor: color + '18' }]}
      >
        <Icon size={compact ? 19 : 30} color={color} />
      </View>
      <Text style={[styles.text, !compact && styles.center]}>{children}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  empty: { alignItems: 'center', gap: 14, paddingHorizontal: 16, paddingVertical: 28 },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 6 },
  mark: { padding: 16, borderRadius: 20 },
  small: { padding: 9, borderRadius: 12 },
  text: { flexShrink: 1, color: palette.muted, fontSize: 15, lineHeight: 22 },
  center: { maxWidth: 310, textAlign: 'center' },
});
