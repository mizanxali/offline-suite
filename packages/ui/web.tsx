import type { CSSProperties } from 'react';
import { apps, type AppId } from '@suite/contracts';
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
  Map as MapIcon,
  Video,
  Sparkles,
} from 'lucide-react';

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
  maps: MapIcon,
  meet: Video,
  ai: Sparkles,
};

export function AppTitle({ id }: { id: AppId }) {
  const Icon = icons[id];
  const [, name, , color] = apps.find(([slug]) => slug === id)!;
  return (
    <h1 className="app-title">
      <span className="app-mark" style={{ '--accent': color } as CSSProperties}>
        <Icon size={23} strokeWidth={2} aria-hidden />
      </span>
      {name}
    </h1>
  );
}
